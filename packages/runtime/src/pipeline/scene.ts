import { catalogSelectionHints, validateCatalogChanges } from "../state-catalog.ts"
import { modelError } from "@effect-tavern/provider"
import { mask, readFault, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Effect, Schema } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Card } from "../card.ts"
import type { ContextEngine } from "../context-engine/index.ts"
import { holds, type Cond } from "../cond.ts"
import type { Derived, Node } from "../derived.ts"
import { NodeId } from "../ids.ts"
import { textOf as proseOf, type Input, type RecordFact } from "../journal.ts"
import * as Log from "../log.ts"
import { expand } from "../names.ts"
import { Rejected } from "../rejected.ts"
import type { Revision } from "../revision.ts"
import type { Asked, Change, TheaterMode, Turn, TurnError } from "../session.ts"
import { PostStageId, setStage, type StageKey, type StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import { applyPatch } from "../state.ts"
import { refuseLogicOwned } from "../state-authority.ts"
import { isAutoTheater, type Theater } from "../theater.ts"
import { executeRecord, sceneOf, type EstablishedScene } from "../capabilities/record.ts"
import { executeTheater } from "../capabilities/theater.ts"
import { staged } from "../fragment.ts"
import { bound } from "./bind.ts"
import { failedCall, type callsFor } from "./calls.ts"
import type { Emit } from "./events.ts"
import { unpolished, unrecordedTo } from "./outcome.ts"
import type { Guarded, TurnSignal } from "./signal.ts"
import type { StoryLog } from "./story.ts"

export type Transition = Partial<Pick<Turn, "boundary" | "passage" | "over">>
export type Passage = NonNullable<Card["passages"]>[number]

/** A stage's failure on its node, from the fault that ended it. */
export const faulted = (fault: Fault, code: StageRecord["code"] = fault.code): StageRecord => ({
  status: "failed",
  code,
  error: mask(fault.message),
})

export const failed = (e: TurnError): StageRecord => {
  const fault = readFault(e)
  return faulted(fault, e instanceof NoModel ? e.code : fault.code)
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

  /** What a node established, as record, the theaters and the storybook's cues read it: its prose with the player's
   *  line beside it, or the facts its command set down. None when it has neither: what the player only meant is not
   *  a scene. */
  const established = (t: Turn): EstablishedScene | undefined => {
    const text = proseOf(t.reply)
    if (text) {
      return {
        kind: "prose",
        prose: text,
        playerLine: t.input.text,
        ...(t.input.note !== undefined && { playerNote: t.input.note }),
      }
    }
    return t.facts === undefined ? undefined : { kind: "facts", facts: t.facts }
  }

  const project = (t: Turn): Node => derived.at(chain(t.id)).node()
  /** A committed change as the session tells it, stamped with the revision its commit left. */
  const change = (c: Log.Change<Turn> & { readonly revision: Revision }): Change => {
    const primary = c.node ?? c.nodes?.[0]
    return {
      head: c.head,
      revision: c.revision,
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
    scene: Turn,
  ): Effect.Effect<RecordFact, TurnError> =>
    Effect.gen(function* () {
      const est = established(scene)
      if (compiledState.isEmpty || !est) return { patches: [], events: [] }
      const read = sceneOf(est)
      const stateSignature = expand(compiledState.tsSignature, layer().names)
      const normalize = logic?.hasNormalize
        ? (next: Schema.Json, prev: Schema.Json) => logic.normalize(next, prev, scene.seed)
        : undefined
      // Code Mode scripts mutate a full state clone and return `FullNextState` directly (never through `mergeDraft`,
      // which would double `x-fold: "append"` arrays or resurrect deleted dynamic keys).
      const bakeFull = (nextState: Schema.Json | undefined, events: readonly string[]): RecordFact => {
        // what card.logic owns is read, never written, by record (state.ts `refuseLogicOwned`)
        refuseLogicOwned(compiledState, baseState, nextState ?? baseState)
        const patches = compiledState.bakePatch(baseState, nextState ?? baseState, normalize)
        validateCatalogChanges(compiledState, baseState, applyPatch(baseState, patches), catalogs(), (when) =>
          holds(when as Cond, context),
        )
        return { patches, events }
      }
      const model = yield* calls.resolveModel("record", emit)
      const run = bound(calls, emit, signal, { resolved: { record: model } })
      if (contextEngine.shouldUseRecordCodeMode(model)) {
        return yield* run(
          contextEngine.runRecordCodeMode({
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
            input: read.input,
            prose: read.prose,
            bake: bakeFull,
            resolvedModel: model,
          }),
        )
      }
      return yield* run(
        executeRecord({
          stateSpec: compiledState,
          priorState: baseState,
          scene: est,
          standingContext: {
            ...staged(layer(), context),
            hasPlayerCharacter: card.hasPlayerCharacter,
            names: layer().names,
          },
          catalogs: catalogs(),
          context,
          ...(scene.seed !== undefined && { seed: scene.seed }),
          ...(logic && { logic }),
        }),
      )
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
    scene: EstablishedScene,
    { context }: Pick<ReturnType<typeof sceneContext>, "context">,
    mode: TheaterMode,
  ) =>
    executeTheater({
      theater: t,
      scene,
      mode,
      context,
      ...(!compiledState.isEmpty && { visibleState: compiledState.visibleState(context.state as Schema.Json) }),
      catalogs: catalogs(),
      standingContext: {
        ...staged(layer(), context),
        hasPlayerCharacter: card.hasPlayerCharacter,
        names: layer().names,
      },
      asks: askedOf([t]),
    }).pipe(
      bound(calls, emit),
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

  /** One node rewritten in place. `fold`: the change moves what the node folds to, so every node after it folds
   *  anew; their stored bytes stay as they are (the fold's caches key on the state each stands on) and the change
   *  names them `invalidated` for a client to read again. */
  const amend = (
    nodeId: NodeId,
    reduce: (t: Turn) =>
      | {
          readonly node: Turn
          readonly fold: boolean
          readonly bodies?: ReadonlyMap<ObjectId, string>
          /** The background's own keeping (motifs, a handoff, a dream): nothing a reader paints, the revision stands. */
          readonly quiet?: true
        }
      | undefined,
    emit?: Emit,
  ): Change | undefined => {
    const r = reduce(turnOf(nodeId))
    if (!r) return undefined
    // the node's own motifs were drawn from the scene it folded to; a fold moves it, so they go (the next prepare draws
    // them again). Nothing after the node is touched.
    const { motifs: _stale, ...unprepared } = r.node
    const node = r.fold && r.node.motifs !== undefined ? unprepared : r.node
    const bumped = emit ? { ...node, stageRevision: (turnOf(nodeId).stageRevision ?? 0) + 1 } : node
    const invalidated = r.fold ? descendantsOf(held.log, nodeId) : []
    const c = change(commit(emit, Log.replace(held.log, bumped), r.bodies, r.quiet))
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

  const saveTheaters = (emit: Emit, nodeId: NodeId, got: Turn["theaters"]) =>
    patch(emit, nodeId, (t) => ({ ...t, theaters: { ...t.theaters, ...got } }))

  /** A leaf's `over` as the card's `over` holds on what it folds to now; a passage's `end` stands as it landed. */
  const closeScene = (node: Turn): Turn => {
    if (node.over === "passage" || Log.children(held.log, node.id).length) return node
    const over = !!card.over && derived.at([...chain(node.parent), node]).isOver()
    if (over === (node.over === "rule")) return node
    if (over) return { ...node, over: "rule" }
    const { over: _, ...rest } = node
    return rest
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
    if (!card.passages?.length || node.over || node.passage) return undefined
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
    established,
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
    readingOf,
    closeScene,
    saveTheaters,
    mark,
  }
}

export type Scene = ReturnType<typeof sceneFor>
