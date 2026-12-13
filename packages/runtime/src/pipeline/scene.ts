import { catalogSelectionHints, validateCatalogChanges } from "../state-catalog.ts"
import { modelError } from "@effect-tavern/provider"
import { mask, readFault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Effect, Schema } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Card } from "../card.ts"
import type { ContextEngine } from "../context-engine/index.ts"
import { holds, type Cond } from "../cond.ts"
import type { Derived, Node } from "../derived.ts"
import { NodeId } from "../ids.ts"
import { textOf as proseOf, type Input } from "../journal.ts"
import * as Log from "../log.ts"
import { expand } from "../names.ts"
import { recordAsk } from "../request.ts"
import { Rejected } from "../rejected.ts"
import type { Asked, Change, TheaterMode, Turn, TurnError } from "../session.ts"
import { PostStageId, setStage, type StageKey, type StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import { applyPatch, mergeDraft, recordOutputSchema } from "../state.ts"
import { compileTheaterSchema, isAutoTheater, theaterAsk, type Theater } from "../theater.ts"
import { failedCall, type callsFor } from "./calls.ts"
import type { Emit } from "./events.ts"
import { stripMachinePreparation } from "./notebook.ts"
import { unpolished, unrecordedTo, type RecordResult } from "./outcome.ts"
import type { Guarded, TurnSignal } from "./signal.ts"
import type { StoryLog } from "./story.ts"

export type Transition = Partial<Pick<Turn, "boundary" | "passage" | "end">>
export type Passage = NonNullable<Card["passages"]>[number]

export const failed = (e: TurnError): StageRecord => {
  const fault = readFault(e)
  return { status: "failed", code: e instanceof NoModel ? e.code : fault.code, error: mask(fault.message) }
}

export const unreadable = (node: NodeId, cause: unknown) =>
  new Rejected({
    message: `node ${node}: its scene cannot be read (${cause instanceof Error ? cause.message : String(cause)})`,
  })

export const readScene = <T>(node: NodeId, read: () => T) =>
  Effect.try({ try: read, catch: (cause) => unreadable(node, cause) })

type Context = ReturnType<ReturnType<Derived["at"]>["context"]>

export interface Reading {
  readonly input: Input
  readonly pre: Context
}

export const sceneFor = (
  A: Assembly,
  story: StoryLog,
  derived: Derived,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
) => {
  const { held, chain, turnOf, commit } = story
  const { ask, obj, resolveModel } = calls
  const { prepared } = A
  const card = prepared.card
  const compiledState = prepared.state
  const logic = prepared.logic
  const layer = () => A.resolved
  const layerTrace = () => A.trace
  const packNames = () => A.packNames
  const catalogs = () => A.catalogs
  const L = () => A.lore
  const named = (text: string) => expand(text, layer().names)
  const theaters = () => layer().theaters

  const askedOf = (picks: readonly Pick<Theater, "id">[]): Asked[] =>
    theaters()
      .filter((t) => picks.some((x) => x.id === t.id))
      .map(({ id, label, schema, surface, from }) => ({
        id,
        ...(label !== undefined && { label }),
        ...(schema !== undefined && { schema }),
        ...(surface !== undefined && { surface }),
        from,
      }))

  const project = (t: Turn): Node => derived.at(chain(t.id)).node()
  const change = (c: Log.Change<Turn>): Change => {
    const primary = c.node ?? c.nodes?.[0]
    return {
      head: c.head,
      ...(c.dropped && { dropped: c.dropped }),
      ...(primary && { node: project(primary) }),
    }
  }

  const record = (
    emit: Emit,
    signal: TurnSignal,
    path: readonly Turn[],
    anchorNodeId: NodeId,
    context: Context,
    baseState: Schema.Json,
    scene: Pick<Turn, "input" | "reply" | "deliveries" | "direction" | "seed">,
  ): Effect.Effect<RecordResult, TurnError> =>
    Effect.gen(function* () {
      if (compiledState.isEmpty) return { patches: [], events: [] }
      const stateSignature = expand(compiledState.tsSignature, layer().names)
      const normalize = logic?.hasNormalize
        ? (next: Schema.Json, prev: Schema.Json) => logic.normalize(next, prev, scene.seed)
        : undefined
      // Code Mode scripts mutate a full state clone and return `FullNextState` directly (never through `mergeDraft`,
      // which would double `x-fold: "append"` arrays or resurrect deleted dynamic keys).
      const bakeFull = (nextState: Schema.Json | undefined, events: readonly string[]): RecordResult => {
        const patches = compiledState.bakePatch(baseState, nextState ?? baseState, normalize)
        validateCatalogChanges(compiledState, baseState, applyPatch(baseState, patches), catalogs(), (when) =>
          holds(when as Cond, context),
        )
        return { patches, events }
      }
      // Zero-code `calls.obj` returns a `SparseDraft` merged over `baseState`.
      const bakeDraft = (draftState: Schema.Json | undefined, events: readonly string[]): RecordResult => ({
        patches: compiledState.bakePatch(
          baseState,
          draftState !== undefined ? mergeDraft(baseState, draftState, compiledState) : baseState,
          normalize,
        ),
        events,
      })
      const model = yield* resolveModel("record", emit)
      if (contextEngine.shouldUseRecordCodeMode(model)) {
        return yield* contextEngine.runRecordCodeMode({
          emit,
          signal,
          path,
          notes: derived.at(path).notes(),
          anchorNodeId,
          seed: scene.seed ?? 0,
          context,
          baseState,
          stateSignature: [
            stateSignature,
            catalogSelectionHints(compiledState, catalogs(), (when) => holds(when as Cond, context)),
          ]
            .filter(Boolean)
            .join("\n"),
          input: scene.input,
          direction: scene.direction,
          prose: proseOf(scene.reply),
          bake: bakeFull,
          resolvedModel: model,
        })
      }
      const isOpen = (when: unknown) => holds(when as Cond, context)
      const schema = recordOutputSchema(compiledState, catalogs(), isOpen)
      const msgs = ask(
        context,
        scene.input,
        recordAsk({
          state: JSON.stringify(baseState),
          schema: stateSignature,
          direction: scene.direction,
          prose: proseOf(scene.reply),
        }),
      )
      let settled: RecordResult = { patches: [], events: [] }
      yield* obj(emit, "record", schema as Schema.Codec<unknown>, msgs, {
        resolved: model,
        validate: (value) => {
          const raw = value as { state?: Schema.Json; events?: readonly string[] }
          settled = bakeDraft(raw.state, raw.events ?? [])
        },
      })
      return settled
    })

  const sceneContext = (path: readonly Turn[], node: Turn) => {
    const pre = derived.at(path).settle(node).pre
    const context = derived.at(path).context(pre)
    return { view: path, pre, context }
  }

  const recordWork = (path: readonly Turn[], node: Turn) => {
    const { view, pre, context } = sceneContext(path, node)
    return {
      view,
      pre,
      context,
      needsRecord: !compiledState.isEmpty,
      theaters: theaters().filter(isAutoTheater),
    }
  }

  const theater = (
    emit: Emit,
    t: Theater,
    scene: Pick<Turn, "input" | "reply" | "deliveries" | "direction">,
    { context }: Pick<ReturnType<typeof sceneContext>, "context">,
    mode: TheaterMode,
  ) =>
    Effect.gen(function* () {
      if (mode === "auto" && t.when && !holds(t.when, context)) return {}
      const compiled = compileTheaterSchema(t, catalogs(), context)
      if (!compiled) return {}
      const msgs = ask(context, scene.input, {
        stage: "record",
        state: compiledState.isEmpty
          ? undefined
          : JSON.stringify(compiledState.visibleState(context.state as Schema.Json)),
        direction: scene.direction,
        asks: [`${t.id}: ${theaterAsk(t, context)}`],
        prose: proseOf(scene.reply),
      })
      const schema = Schema.Struct({ [t.id]: compiled as Schema.Codec<unknown> })
      const out = yield* obj(emit, "record", schema, msgs, { product: t.id, asks: askedOf([t]), mode })
      return { [t.id]: out[t.id] }
    }).pipe(
      Effect.catchDefect((cause) => {
        const error = modelError(cause)
        return emit({
          ...failedCall("record", [], undefined, Date.now(), error),
          product: t.id,
          asks: askedOf([t]),
          mode,
        }).pipe(Effect.andThen(Effect.fail(error)))
      }),
    )

  const descendantsOf = (log: Log.Log<Turn>, nodeId: NodeId): NodeId[] => {
    const seen = new Set<NodeId>([nodeId])
    const after: NodeId[] = []
    for (const t of [...log.nodes.values()].sort((a, b) => a.id - b.id)) {
      if (t.parent !== null && seen.has(t.parent)) {
        seen.add(t.id)
        after.push(t.id)
      }
    }
    return after
  }

  const stageWrite = (node: Turn) =>
    Log.replace(held.log, { ...node, stageRevision: (turnOf(node.id).stageRevision ?? 0) + 1 })

  const amend = (
    nodeId: NodeId,
    reduce: (
      t: Turn,
    ) => { readonly node: Turn; readonly fold: boolean; readonly bodies?: ReadonlyMap<ObjectId, string> } | undefined,
    emit?: Emit,
  ): Change | undefined => {
    const r = reduce(turnOf(nodeId))
    if (!r) return undefined
    const target = r.fold ? stripMachinePreparation(r.node) : r.node
    const bumped = emit ? { ...target, stageRevision: (turnOf(target.id).stageRevision ?? 0) + 1 } : target
    const invalidated = r.fold ? descendantsOf(held.log, nodeId) : []
    const updated: Turn[] = [bumped]
    if (r.fold && invalidated.length) {
      for (const id of invalidated) {
        const cur = turnOf(id)
        const cleaned = stripMachinePreparation(cur)
        if (cleaned !== cur) updated.push(cleaned)
      }
    }
    const next = Log.replaceMany(held.log, updated)
    const c = change(commit(emit, next, r.bodies))
    return invalidated.length ? { ...c, invalidated } : c
  }

  const amended = (
    emit: Emit,
    nodeId: NodeId,
    reduce: (t: Turn) => { readonly node: Turn; readonly fold: boolean } | undefined,
  ): Effect.Effect<void, Rejected> =>
    Effect.suspend(() => {
      try {
        const c = amend(nodeId, reduce, emit)
        return c ? emit({ kind: "change", ...c }) : Effect.void
      } catch (cause) {
        if (cause instanceof Rejected) return Effect.fail(cause)
        throw cause
      }
    })

  const patch = (emit: Emit, nodeId: NodeId, reduce: (t: Turn) => Turn) =>
    Effect.suspend(() => emit({ kind: "change", ...change(commit(emit, stageWrite(reduce(turnOf(nodeId))))) }))

  const mark = (emit: Emit, nodeId: NodeId, key: StageKey, record: StageRecord) =>
    patch(emit, nodeId, (t) => setStage(t, key, record))

  const passageDone = (nodeId: NodeId) =>
    held.commit(Log.replace(held.log, setStage(turnOf(nodeId), "passage", { status: "committed" })))

  const saveTheaters = (emit: Emit, nodeId: NodeId, got: Turn["theaters"]) =>
    patch(emit, nodeId, (t) => ({ ...t, theaters: { ...t.theaters, ...got } }))

  const closeScene = (node: Turn): Turn => {
    if ((!card.over && !node.beforeOver) || Log.children(held.log, node.id).length) return node
    const settled = derived.at([...chain(node.parent), node])
    if (settled.isOver()) return node.end === "over" ? node : { ...node, end: "over", beforeOver: node.end }
    if (node.end !== "over") return node
    const { beforeOver, ...rest } = node
    if (beforeOver) return { ...rest, end: beforeOver }
    return node.passage ? node : { ...rest, end: node.stages?.narrate?.status === "failed" ? "truncated" : "end" }
  }

  const declined = (t: Turn, stage: PostStageId): { node: Turn; fold: boolean } | undefined => {
    const was = t.stages?.[stage]?.status
    if (was === "skipped") return undefined
    if (was !== "committed") return { node: setStage(t, stage, { status: "skipped" }), fold: false }
    if (stage === "polish") return { node: unpolished(t), fold: false }
    if (stage === "record") return { node: closeScene(unrecordedTo(t)), fold: true }
    return undefined
  }

  const concluded = <A, E extends TurnError>(
    emit: Emit,
    nodeId: NodeId,
    stage: PostStageId,
    g: Guarded<A, E>,
    done: (a: A) => Effect.Effect<void, TurnError>,
  ): Effect.Effect<Guarded<A, E>["kind"], TurnError> =>
    Effect.gen(function* () {
      if (g.kind === "skip") yield* amended(emit, nodeId, (t) => declined(t, stage))
      else if (g.kind === "failed") {
        if (turnOf(nodeId).stages?.[stage]?.status === "committed") return yield* Effect.fail(g.error)
        yield* mark(emit, nodeId, stage, failed(g.error))
      } else if (g.kind === "done") yield* done(g.value)
      return g.kind
    })

  const passageAt = (nodeId: NodeId): Passage | undefined => {
    const node = turnOf(nodeId)
    if (!card.passages?.length || node.end === "over" || node.passage) return undefined
    if ((node.parent === null && !node.input.text) || Log.children(held.log, nodeId).length) return undefined
    const context = derived.at(chain(nodeId)).context()
    return card.passages.find((p) => holds(p.when, context))
  }

  const readingOf = (t: Turn): Reading => ({
    input: t.input,
    pre: sceneContext(chain(t.parent), t).context,
  })

  return {
    card,
    compiledState,
    logic,
    derived,
    layer,
    layerTrace,
    packNames,
    catalogs,
    L,
    named,
    theaters,
    project,
    change,
    sceneContext,
    theater,
    patch,
    amended,
    recordWork,
    record,
    concluded,
    declined,
    amend,
    passageAt,
    passageDone,
    readingOf,
    closeScene,
    saveTheaters,
    mark,
  }
}

export type Scene = ReturnType<typeof sceneFor>
