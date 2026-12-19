// One story's log, public projections and action protocol. Each action captures a fresh assembly.
// The turn and its single-stage actions share the pipeline in pipeline/run.ts.
import { type HatId, ModelId, type NodeId, ProviderId, StoredHatId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { sourcesAt, timelineNode, turnDetail, type ActiveContextView, type TimelineNode } from "./projection.ts"
import type { EmptyStory, TimelineSnapshot } from "./api.ts"
import { windowBudget, WindowSetting, type WindowBudgetPolicy } from "./budget.ts"
import type { OnExchange, Exchange } from "@effect-tavern/provider/src/exchange.ts"
import { ModelError, type Usage, type Fault } from "@effect-tavern/provider/src/fault.ts"
import type { Message, Model, Part } from "@effect-tavern/provider/src/call.ts"
import type { BoundDecision } from "@effect-tavern/provider/src/decide.ts"
import { Effect, Schema, Stream } from "effect"
import type { Card } from "./card.ts"
import { derivedFor, makeTurnMemoCore, type Node } from "./derived.ts"
import type { Hat } from "./fragment.ts"
import type { Input, Turn as TurnOf } from "./journal.ts"
import { activeKnotViews } from "./storybook.ts"
import type { Revision, RevisionClock, StaleRevision } from "./revision.ts"
export { AdvanceCommand, LogicTrigger, SessionCommand, StageCommand, decodeCommand } from "./session-command.ts"
import type { ExecutionPlan, PipelinePolicy } from "./plan.ts"
import * as Log from "./log.ts"
import { type Resolved, type Rows } from "./layer.ts"
import { assemble, prepareCard, type Assembly, type PreparedCard } from "./assembly.ts"
import { effectiveResidency } from "./frontend/schema.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import type { MessageTrace, WireErrorInfo, WrapTrace } from "./trace.ts"
import type { Theater } from "./theater.ts"
import { actsFor } from "./session-act.ts"
import type { StoryContextPort } from "./context-engine/index.ts"
import { freshTurns } from "./context-engine/dream.ts"
import { contextFor, notesFor } from "./session-notes.ts"
import { performer } from "./perform.ts"
import { sameFlags, sameValue } from "./same.ts"
import type { ObjectId } from "./storage.ts"
import type { RunCodeModeEffect } from "./sandbox/index.ts"
import type { PureInvoker } from "./state-check.ts"
import { pipelineFor } from "./pipeline/run.ts"
import { storyLog } from "./pipeline/story.ts"

export type Turn = TurnOf
export const phases = ["lookup", "direct", "narrate", "polish", "record"] as const
export type Phase = (typeof phases)[number]
export const hatPhases = ["narrate", "polish", "record"] as const
export type HatPhase = (typeof hatPhases)[number]
export const Pair = Schema.Struct({ provider: ProviderId, model: ModelId })
export const Routing = Schema.Struct({
  default: Schema.optionalKey(Pair),
  hat: Schema.optionalKey(StoredHatId),
  /** The player's window ceiling for every story that keeps none of its own (projection.ts `windowBudget`). */
  budget: Schema.optionalKey(WindowSetting),
  stages: Schema.optionalKey(
    Schema.Struct(Object.fromEntries([...phases, "author"].map((p) => [p, Schema.optionalKey(Pair)]))),
  ),
  stageHats: Schema.optionalKey(
    Schema.Struct(
      Object.fromEntries(hatPhases.map((p) => [p, Schema.optionalKey(Schema.Union([StoredHatId, Schema.Null]))])),
    ),
  ),
})
export type Routing = {
  default?: typeof Pair.Type
  hat?: HatId
  budget?: WindowSetting
  stages?: Partial<Record<Phase | "author", typeof Pair.Type>>
  stageHats?: Partial<Record<HatPhase, HatId | null>>
}
export type Pair = typeof Pair.Type

export type { Node } from "./derived.ts" // internal complete projection; clients use projection.ts
/** Where a narration's prose streams before it is written onto its pending node: under `parent`, with the turn's
 *  line (a passage's has none). A narrate stage with no target goes on in the draft already open (a continuation). */
export interface DraftTarget {
  readonly parent: NodeId | null
  readonly input: Input
}
export type Event =
  | { kind: "exchange"; phase: Phase; attempt: number; model: string; exchange: Exchange; via?: "decision" }
  | { kind: "stage"; phase: Phase; draft?: DraftTarget }
  // the turn's plan, frozen before its first model call: each stage on or off, and the layer that decided it (plan.ts)
  | { kind: "plan"; plan: ExecutionPlan }
  | { kind: "delta"; part: Part }
  // `via: "decision"`: a stage's pass on the decision model (`decisionPass`), not a language model call
  // every call a stage makes, landed or failed: `model` the model's own id, `fault` (provider fault.ts) when it failed
  // (the stream fails right after); only an interrupted turn's call in flight may report nothing
  | {
      kind: "call"
      phase: Phase
      msgs: readonly Message[]
      out: unknown
      usage: Usage
      ms: number
      at?: number // when it started, epoch ms (absent, like `asks` and `mode`, on calls stored before them)
      product?: string // the theater product this call generates
      asks?: readonly Asked[] // record: the products the call asked for, as they were declared then
      mode?: TheaterMode // theater: what ran it
      task?: "dream" | "handoff" // direct: keeping the branch's notes, or the window's prose handoff, not motifs
      via?: "decision"
      model?: string
      fault?: Fault
      trace?: readonly MessageTrace[]
      wireError?: WireErrorInfo
      deliver?: "tool" // narrate's prose asked through the narrative tool (the worn hat's `deliver`)
      // under `deliver`: the delivery tool as sent (#221; absent on calls stored before it, which sent the defaults)
      tool?: { name: string; description: string; param: string }
      // under the hat's wrap (#220): `msgs` is the outer shell and `tool.description` holds the wrapped context;
      // `wrap`, present exactly then, maps it (its traces' spans and sections, raw templates stripped as in `trace`)
      wrap?: WrapTrace
      /** `"off"` when the call wrote no cache (provider cache.ts: the connection's `"off"`, a hat's wrap, or a one-shot). */
      cache?: "off"
    }
  | ({ kind: "change" } & Change) // the log moved: a node landed or was amended, nodes dropped, and where head is now
/** A call as an action reports it: on the stream, and filed with the node it belongs to (`Filed`). */
export type Call = Extract<Event, { kind: "call" }>
/** What a commit files beside its change, in the same store write (log.ts `Store`'s meta): the calls an action reported
 *  since its last filing, under the node they belong to. A node change takes them under its node; calls no node change
 *  takes ride a node-less change (head where it is) under the node the action last reported, or the one it is about. */
export type Filed = {
  readonly node: NodeId
  readonly calls: readonly Call[]
  /** The note bodies the change's nodes name and the store may not hold yet, by content hash. */
  readonly bodies?: ReadonlyMap<ObjectId, string>
}
/** A story's persistence. Contract: one holder at a time. The store gives a story to one live session, never two at once
 *  (the server's SQLite file: one process holds it, another opens its own); opening a story turns every node a dead run
 *  left `pending` into `failed` before any action (pipeline/story.ts), sound only because no other holder can be
 *  running that turn. A store shared by live holders would need a lease per pending node instead. */
export type Store = Log.Store<Turn, Filed>
/** A product as a call asked for it: what its answer is called, how it is drawn, and whose it is (layer.ts `From`). */
export type Asked = Pick<Theater, "id" | "label" | "schema" | "surface"> & { from: string }
export type TheaterMode = "auto" | "demand"
/** An action the story's state refuses now; the message is the reason, shown as the turn's error. */
export { Rejected } from "./rejected.ts"
export { cardView } from "./card-view.ts"
/** What an action's stream can fail with. */
export type TurnError = ModelError | Rejected | ConnectionError | NoModel | StaleRevision
export type Events = Stream.Stream<Event, TurnError>
export type Change = Log.Change<Node> & { invalidated?: readonly NodeId[]; revision: Revision } // the revision it left
export type { TurnSignal } from "./pipeline/signal.ts"
/** Runs an action's stream and gives back the node it ended with. */
export const outcome = <E>(events: Stream.Stream<Event, E>): Effect.Effect<Turn, E> =>
  Stream.runLast(events.pipe(Stream.filter((event) => event.kind === "change"))).pipe(
    Effect.map((last) => {
      if (last._tag === "None" || last.value.kind !== "change" || !last.value.node)
        throw new Error("action ended without a node")
      return last.value.node.turn
    }),
  )
export const makeSession = ({
  card,
  rows,
  model: modelFor,
  decision: decisionFor,
  store,
  hat,
  policy: P = windowBudget(),
  preparePure,
  runCodeModeEffect,
  evidence,
  storyPolicy,
  revision,
}: {
  /** The card: one fixed card, or its latest version read on every request (library.ts: the shelf's `prepared`), so a
   *  card edit reaches an open story with no new session. */
  card: Card | (() => PreparedCard)
  rows: () => Rows // the player's rows on this card, read on every request (library.ts)
  /** The model each stage runs on (provider `bind`), asked on every call like `hat`: the library's routing, in force
   *  from the next request. lookup and direct can take a light model; record answers readouts (state judgement), not
   *  pure extraction: never route it down by default. */
  model: (phase: Phase, onExchange?: OnExchange) => Model
  /** The install's enabled Decision connection, resolved on demand with the caller's exchange observer. */
  decision?: (onExchange?: OnExchange) => BoundDecision | undefined
  store?: Store // the log's persistence, with the calls filed beside each node; none = in memory
  hat?: (id: string) => Hat | undefined // a connection's hat by id, read per request (library.ts); none = no hat
  // the window's budget, a value or read on every fold (library.ts `budget`: the narrate model's and the player's, so
  // an edit of either is in force from the next request); tests pass a small budget to fold short scripted prose
  policy?: WindowBudgetPolicy | (() => WindowBudgetPolicy)
  /** Optional QuickJS pure-logic compiler for inline `Card` values with `card.logic`. */
  preparePure?: (source: string) => PureInvoker
  /** Optional QuickJS Tier 1 Code Mode runner for off-stage stages. */
  runCodeModeEffect?: RunCodeModeEffect
  /** The branch's evidence and its notes' bodies; none = read off the log and what this session filed. */
  evidence?: StoryContextPort
  /** The player's policy for this story (library.ts `story.policy`), read on every turn and every background trigger:
   *  the outer clamp over the card, its knots and any command (plan.ts). */
  storyPolicy?: () => PipelinePolicy | undefined
  revision?: RevisionClock
}) => {
  const fixed = typeof card === "function" ? undefined : prepareCard(card, 0, undefined, { preparePure })
  const getPrepared = typeof card === "function" ? card : () => fixed!
  const context = contextFor(store, evidence)
  const story = storyLog(context.store, revision)
  const contextPort = context.port(() => story.held.log)
  const { held, chain, turnOf } = story
  let policy: WindowBudgetPolicy | undefined // one read for a synchronous snapshot; never retained across requests
  const policyOf = () => (typeof P === "function" ? P() : P)
  const core = makeTurnMemoCore()

  /** Everything one assembly decides, over the story's state. A turn takes one before its stream starts and keeps it
   *  through record, its theaters and its passage; a synchronous read takes one per call. */
  const scope = (A: Assembly, budget?: WindowBudgetPolicy) => {
    const derived = derivedFor(core, A, () => budget ?? policy ?? policyOf())
    const pipeline = pipelineFor(
      A,
      story,
      derived,
      { model: modelFor, decision: decisionFor, hat },
      { evidence: contextPort, runCodeModeEffect, story: storyPolicy, card: () => getPrepared().card },
    )
    const { card, compiledState, theaters, catalogs, change } = pipeline
    const views = A.prepared.views
    const moveHead = (next: Parameters<typeof held.commit>[0]) => {
      const old = held.log.head
      const result = change(held.commit(next))
      if (old === result.head || !views.some((v) => effectiveResidency(v) === "latest")) return result
      const affected = [old, result.head].filter((id): id is NodeId => id !== null && held.log.nodes.has(id))
      return { ...result, invalidated: affected }
    }

    const toTimeline = (parents: readonly Turn[], n: Node): TimelineNode => {
      let ctx: ReturnType<ReturnType<typeof derived.at>["context"]> | undefined
      const context = () => (ctx ??= derived.at([...parents, n.turn]).context())
      const matches = nodeCondition(n.state, n.events, context)
      const media = projectNodeMedia({
        media: card.media,
        theaters: theaters(),
        catalogs: catalogs(),
        turnTheaters: n.turn.theaters,
        state: n.state,
        events: n.events,
        context,
      })
      const titles = A.packTitles
      const node = timelineNode(n, derived.at(parents).state, compiledState, theaters(), media, (id) =>
        Object.hasOwn(titles, id) ? titles[id] : undefined,
      )
      const applicable = views.filter((v) => !v.when || matches(v.when))
      if (views.length) Object.assign(node, sourcesAt(n.turn, compiledState))
      // a latest view reads the head; a head written pending is its run's, the reader on its parent until it lands
      const at = held.log.head === null ? undefined : held.log.nodes.get(held.log.head)
      const head = n.id === at?.id || (at?.proseStatus === "pending" && n.id === at.parent)
      if (views.some((v) => effectiveResidency(v) !== "latest" || (head && applicable.includes(v)))) {
        node.state = n.state
        if (Object.keys(n.derived).length) node.derived = n.derived
      }
      if (views.some((v) => v.when)) node.applicableViews = applicable.filter((v) => v.when).map((v) => v.id)
      return node
    }
    /** The story before its first turn: each guarded view's `when` judged on the card's starting state, as a node's. */
    const emptyStory = (): EmptyStory => {
      if (!views.length) return {}
      const start = derived.at([])
      const matches = nodeCondition(start.state, [], () => start.context())
      return {
        state: start.state,
        derived: start.derived,
        ...(views.some((v) => v.when) && {
          applicableViews: views.filter((v) => v.when && matches(v.when)).map((v) => v.id),
        }),
      }
    }

    return { ...pipeline, moveHead, toTimeline, emptyStory }
  }
  let cachedAssembly:
    | {
        prepared: PreparedCard
        pack: Rows["pack"]
        local: Rows["local"]
        persona: Rows["persona"]
        onFlags: readonly (boolean | undefined)[] | undefined
        value: Assembly
      }
    | undefined
  /** The request's assembly: the card's latest version under the player's rows as they stand now. */
  const assembly = (r: Rows = rows()) => {
    const prepared = getPrepared()
    if (
      cachedAssembly &&
      cachedAssembly.prepared === prepared &&
      (!fixed || sameFlags(cachedAssembly.onFlags, fixed.card.theaters)) &&
      sameValue(cachedAssembly.pack, r.pack) &&
      sameValue(cachedAssembly.local, r.local) &&
      sameValue(cachedAssembly.persona, r.persona)
    ) {
      cachedAssembly.pack = r.pack
      cachedAssembly.local = r.local
      cachedAssembly.persona = r.persona
      return cachedAssembly.value
    }
    const value = assemble(prepared, r)
    cachedAssembly = {
      prepared,
      pack: r.pack,
      local: r.local,
      persona: r.persona,
      onFlags: fixed?.card.theaters?.map((t) => t.on),
      value,
    }
    return value
  }
  const now = () => scope(assembly())

  const { note, setNote, forgetNote } = notesFor(now, chain, contextPort)
  return {
    /** The story's one write: a command (session-command.ts), its stream (perform.ts). */
    perform: performer({ now, story, prepared: getPrepared, setNote, forgetNote }),
    note,
    /** A static node under `parent` (pipeline/run.ts `greet`): the greet command's own write, and a fixture's. */
    greet: (...args: Parameters<ReturnType<typeof scope>["greet"]>) => now().greet(...args),
    context: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).context(),
    /** The entries a turn under `nodeId` could look up, as catalog lines: unlocked, model-readable, not in the request
     *  (context.ts `units`; the instrument bin/decision-lookup.ts asks them). */
    readable: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).lookup().units(),
    /** Resource snapshots currently resident on the path at `nodeId` (permanent and in-window deliveries). */
    resident: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).resident(),
    activeContext: (nodeId: NodeId | null): ActiveContextView => {
      if (nodeId !== null && !held.log.nodes.has(nodeId)) throw new Rejected({ message: "no node " + nodeId })
      const S = now()
      const here = S.derived.at(chain(nodeId))
      return {
        state: S.compiledState.visibleState(here.state),
        derived: here.derived,
        playerCatalog: here.playerCatalog(),
      }
    },
    projectTimeline: (n: Node): TimelineNode => now().toTimeline(chain(n.parent), n),
    timelineNode: (id: NodeId): TimelineNode => {
      const S = now()
      const path = chain(id)
      return S.toTimeline(path.slice(0, -1), S.derived.at(path).node(false))
    },
    /** Every node, and where the story stands: its head, its revision, whether it is empty (api.ts `TimelineSnapshot`). */
    timeline: (): TimelineSnapshot => {
      const S = now()
      return {
        nodes: [...held.log.nodes.values()].map((t) => {
          const path = chain(t.id)
          return S.toTimeline(path.slice(0, -1), S.derived.at(path).node(false))
        }),
        head: held.log.head,
        next: held.log.next,
        empty: S.emptyStory(),
        revision: story.revision(),
      }
    },
    revision: story.revision, // the revision the story stands at (revision.ts)
    detail: (id: NodeId) => {
      const S = now()
      const path = chain(id)
      const at = S.derived.at(path)
      return turnDetail(
        at.node(false),
        S.derived.at(path.slice(0, -1)).state,
        S.compiledState,
        at.notes(),
        freshTurns(path).length,
        activeKnotViews(S.card.storybook, at.activeKnots(), S.layer().names, at.context()),
      )
    },
    node: (id: NodeId): Node => now().project(turnOf(id)),
    /** Complete in-process snapshot for runtime consumers; HTTP uses timeline(). */
    snapshot: (): Log.Snapshot<Node> => {
      const S = now()
      policy = policyOf()
      try {
        return { nodes: [...held.log.nodes.values()].map(S.project), head: held.log.head, next: held.log.next }
      } finally {
        policy = undefined
      }
    },
    /** The log as it stands: head, and every turn by id. */
    get log() {
      return held.log
    },
    /** The card's openings, for the greet action: a new thread is a new root, so the client asks for one by index. */
    get greetings() {
      return getPrepared().card.greetings
    },
    get stateSpec() {
      return getPrepared().card.state
    },
    get compiledState() {
      return getPrepared().state
    },
    /** The card's name and size (`cardView`), as its latest version has them. */
    get meta() {
      return getPrepared().meta
    },
    /** The assembly a request made now would stand on. */
    assembly,
    /** The story's memo core: what a story preview (preview.ts) reads its settlements from. */
    memo: core,
    /** The layer as it stands: what a next request stands on, read fresh. */
    get layer(): Resolved {
      return assembly().resolved
    },
    /** The imagery recent scenes keep reaching for, kept on `id` for the next turn to avoid (pipeline/stages/motifs.ts). */
    prepareMotifs: (id: NodeId, active: () => boolean): Events | undefined => {
      const A = assembly()
      return scope(A).prepareMotifs(id, () => active() && assembly() === A)
    },
    /** The plan a line at the head would freeze (plans.ts `ahead`) and its window's cut, under what the caller read. */
    standing: (r: Rows, stages: PipelinePolicy | undefined, budget: WindowBudgetPolicy) => {
      const S = scope(assembly(r), budget)
      const { tokens, cutAfter } = S.derived.at(chain(held.log.head)).window()
      return { plan: S.ahead(held.log.head, stages), cut: { tokens, ...(cutAfter !== undefined && { cutAfter }) } }
    },
    /** The plan as it stands at a landed node, for the work that follows it outside its turn (plans.ts `planAt`): its
     *  `offstage` opens motifs and the handoff there, its `dream` the story's own dreams. */
    planAt: (id: NodeId) => now().planAt(id),
    /** Keeps the branch's notes up to `id` (pipeline/stages/dreamer.ts); none when there is nothing to do there. */
    prepareDream: (id: NodeId, asked?: boolean): Events | undefined => now().prepareDream(id, asked),
    /** The prose handoff for the window swap ahead, kept on `id` (pipeline/stages/dreamer.ts); none when the window has
     *  not reached its prewarm mark, already holds one, or one was already tried there. */
    prepareHandoff: (id: NodeId): Events | undefined => now().prepareHandoff(id),
    /** A view's `previewAct`: the move `act` would make now, nothing written (session-act.ts). */
    previewAct: actsFor(
      now,
      () => getPrepared().logic,
      () => held.log,
      chain,
    ).previewAct,
  }
}
export type Session = ReturnType<typeof makeSession>
