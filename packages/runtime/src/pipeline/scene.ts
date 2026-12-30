import { hydrateInput } from "../attachment-cas.ts"
import { contextLookup, latest } from "../context.ts"
import { publicMaterial } from "../context-engine/public-view.ts"
import { stageView, type StageViewOptions } from "../context-engine/stage-view.ts"
import type { FrozenPlan, FrozenStageState } from "../plan.ts"
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Card } from "../card.ts"
import type { ContextEngine } from "../context-engine/index.ts"
import { holds } from "../cond.ts"
import type { Derived, Node } from "../derived.ts"
import { NodeId } from "../ids.ts"
import { prose as proseOf, type Input, type RecordFact } from "../journal.ts"
import * as Log from "../log.ts"
import { expand } from "../names.ts"
import { Rejected } from "../rejected.ts"
import type { Revision } from "../revision.ts"
import type { Asked, Change, TheaterMode, Turn, TurnError } from "../session.ts"
import { failed, PostStageId, setStage, type StageKey, type StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import { isAutoTheater, theaterInputPhase, type Theater, type TheaterInputPhase } from "../theater.ts"
import { standingContextOf } from "../capabilities/prompt.ts"
import { executeRecord, type EstablishedScene } from "../capabilities/record.ts"
import { executeTheater } from "../capabilities/theater.ts"
import { bound } from "./bind.ts"
import { failedCall, type callsFor } from "./calls.ts"
import type { Emit } from "./events.ts"
import { unrecordedTo } from "./outcome.ts"
import type { Guarded, TurnSignal } from "./signal.ts"
import type { StoryLog } from "./story.ts"

export type Transition = Partial<Pick<Turn, "boundary" | "passage" | "over">>
export type Passage = NonNullable<Card["passages"]>[number]

export const unreadable = (node: NodeId, cause: unknown) =>
  new Rejected({
    message: `node ${node}: its scene cannot be read (${cause instanceof Error ? cause.message : String(cause)})`,
  })

export const readScene = <T>(node: NodeId, read: () => T) =>
  Effect.try({ try: read, catch: (cause) => unreadable(node, cause) })

type Context = ReturnType<ReturnType<Derived["at"]>["context"]>

/** What a frozen plan says of how its theaters run. */
export type TheaterForms = Pick<FrozenPlan, "theater" | "products">

/** What a theater is written over: the branch before its turn, and the condition scope of its phase. */
export interface TheaterWork {
  readonly view: readonly Turn[]
  readonly context: Context
}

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
  const layer = A.resolved
  const layerTrace = A.trace
  const packNames = A.packNames
  const catalogs = A.catalogs
  const L = A.lore
  const theaters = layer.theaters
  const named = (text: string) => expand(text, layer.names)

  const askedOf = (picks: readonly Pick<Theater, "id">[]): Asked[] =>
    theaters
      .filter((t) => picks.some((x) => x.id === t.id))
      .map((t) => ({
        id: t.id,
        ...(t.label !== undefined && { label: t.label }),
        ...(t.schema !== undefined && { schema: t.schema }),
        ...(t.surface !== undefined && { surface: t.surface }),
        from: t.from,
        inputPhase: theaterInputPhase(t),
      }))

  /** What a node established, as record, the theaters and the storybook's cues read it: its prose with the player's
   *  line beside it, or the facts its command set down. None when it has neither: what the player only meant is not
   *  a scene. */
  const established = (t: Turn): EstablishedScene | undefined => {
    const input = hydrateInput(t.input, contextEngine.evidence.readNoteBodies)
    const attachments = input.attachments && { attachments: input.attachments }
    const text = proseOf(t)
    if (text) {
      return {
        kind: "prose",
        prose: text,
        playerLine: t.input.text,
        ...attachments,
        ...(t.input.note !== undefined && { playerNote: t.input.note }),
      }
    }
    return t.facts === undefined ? undefined : { kind: "facts", facts: t.facts, ...attachments }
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

  /** The literary stages may inspect the branch and the turn’s deliveries without adding disclosures. `companion`: a
   *  card's own role reads only what the turn made public. */
  const observation = (path: readonly Turn[], state: Schema.Json, node: Turn, companion = false) => {
    const here = derived.at(path)
    const told = latest([...here.resident(node.boundary), ...node.deliveries])
    const material: StageViewOptions = {
      state,
      compiled: compiledState,
      settleTurn: derived.settleTurn,
      // of the state being read, which a turn's own action or its record may have moved past the branch's
      derived: here.context(state).derived as Readonly<Record<string, unknown>>,
      notes: here.notes(),
      anchorPath: path,
      activeWindowIds: new Set(node.boundary ? [] : path.slice(here.window().absolute).map((t) => t.id)),
      evidence: contextEngine.evidence,
    }
    return stageView(
      companion
        ? publicMaterial(material, { boundary: node.boundary, told, recalledNotes: node.recalledNotes })
        : { ...material, lookup: contextLookup(here.resources(state, node.read), told) },
    )
  }
  const record = (
    emit: Emit,
    signal: TurnSignal,
    path: readonly Turn[],
    context: Context,
    baseState: Schema.Json,
    scene: Turn,
    execution: FrozenStageState,
  ): Effect.Effect<RecordFact, TurnError> =>
    Effect.suspend(() => {
      const est = established(scene)
      if (compiledState.isEmpty || !est) return Effect.succeed({ patches: [], events: [] })
      return executeRecord({
        execution: execution === "agent" ? "agent" : "direct",
        stateSpec: compiledState,
        priorState: baseState,
        scene: est,
        standingContext: standingContextOf(layer, context),
        catalogs,
        context,
        ...(scene.seed !== undefined && { seed: scene.seed }),
        ...(logic && { logic }),
        history: {
          path,
          notes: derived.at(path).notes(),
          evidence: contextEngine.evidence,
          settleTurn: derived.settleTurn,
          ...(contextEngine.runCodeModeEffect && { runCodeModeEffect: contextEngine.runCodeModeEffect }),
        },
      }).pipe(bound(calls, emit, signal))
    })

  const sceneContext = (path: readonly Turn[], node: Turn) => {
    const pre = derived.at(path).settle(node).pre
    const context = derived.at(path).context(pre)
    return { view: path, pre, context }
  }

  /** `scene`: as the turn opened, before anything it settles. `postState`: as the node folds now, its record and
   *  whatever was written on it since included. */
  const theaterWork = (phase: TheaterInputPhase, nodeId: NodeId): TheaterWork => {
    const node = turnOf(nodeId)
    const path = chain(node.parent)
    return phase === "scene" ? sceneContext(path, node) : { view: path, context: derived.at([...path, node]).context() }
  }

  const recordWork = (path: readonly Turn[], node: Turn) => {
    const { view, pre, context } = sceneContext(path, node)
    return {
      view,
      pre,
      context,
      needsRecord: !compiledState.isEmpty,
      theaters: theaters.filter(isAutoTheater),
    }
  }

  const theater = (
    emit: Emit,
    signal: TurnSignal,
    t: Theater,
    scene: EstablishedScene,
    { context, view }: TheaterWork,
    mode: TheaterMode,
    node: Turn,
    forms: TheaterForms,
  ) => {
    // a plan frozen before products had forms of their own leaves the role to decide, as it did then
    const execution = t.agentRef ? forms.products?.[t.id] : forms.theater === "agent" ? "agent" : "direct"
    return executeTheater({
      execution,
      view: (companion) => observation(view, context.state as Schema.Json, node, companion),
      theater: t,
      scene,
      mode,
      context,
      ...(theaterInputPhase(t) === "postState" &&
        !compiledState.isEmpty && { visibleState: compiledState.visibleState(context.state as Schema.Json) }),
      catalogs,
      standingContext: standingContextOf(layer, context),
      asks: askedOf([t]),
    }).pipe(
      bound(calls, emit, signal),
      Effect.mapError((e) => (e instanceof Rejected ? modelError(e) : e)),
      Effect.catchDefect((cause) => {
        const error = modelError(cause)
        return emit({
          ...failedCall("record", undefined, Date.now(), error),
          product: t.id,
          asks: askedOf([t]),
          mode,
        }).pipe(Effect.andThen(Effect.fail(error)))
      }),
    )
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
          /** The background's own work (motifs, a dream, a companion's media): nothing a command is decided on, so the
           *  revision stands and a line written meanwhile is not refused for it. */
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
    const invalidated = r.fold ? Log.descendants(held.log, nodeId) : []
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
    theaterWork,
    theater,
    patch,
    amended,
    observation,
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
