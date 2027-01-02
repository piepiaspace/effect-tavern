// One story's log, public projections and action protocol. Each action captures a fresh assembly.
// The turn and its single-stage actions share the pipeline in pipeline/run.ts.
import type { NodeId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { turnDetail, type ActiveContextView, type TimelineNode } from "./projection.ts"
import type { TimelineSnapshot } from "./api.ts"
import { windowBudget, type WindowBudget, type WindowView } from "./budget.ts"
import type { ChatObservationSummary } from "./chat-request.ts"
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
import type { ExecutionPlan } from "./plan.ts"
import * as Log from "./log.ts"
import { type Resolved, type Rows } from "./layer.ts"
import { assemble, prepareCard, type Assembly, type PreparedCard } from "./assembly.ts"
import { effectiveResidency } from "./frontend/schema.ts"
import type { MessageTrace, OmittedItem, WireErrorInfo, WrapTrace } from "./trace.ts"
import type { Theater, TheaterInputPhase } from "./theater.ts"
import { actsFor } from "./session-act.ts"
import { timelineOf } from "./session-timeline.ts"
import type { StoryContextPort } from "./context-engine/index.ts"
import { freshTurns } from "./context-engine/dream.ts"
import { chronicleFromCall } from "./context-engine/chronicle.ts"
import { recalledTurns } from "./context-engine/recalled-history.ts"
import { contextFor, notesFor } from "./session-notes.ts"
import { performer } from "./perform.ts"
import { detach } from "./attachment-cas.ts"
import type { ObjectId } from "./storage.ts"
import type { RunCodeModeEffect } from "./sandbox/index.ts"
import type { PureInvoker } from "./state-check.ts"
import { executionOf } from "./pipeline/plans.ts"
import { routesOf } from "./pipeline/routes.ts"
import type { ModelServices } from "./pipeline/calls.ts"
import { defaultAgents, type ResolvedAgents } from "./story-agents.ts"
import type { StageExecution } from "./plan.ts"
import { pipelineFor } from "./pipeline/run.ts"
import { storyLog } from "./pipeline/story.ts"

export type Turn = TurnOf
export const phases = ["lookup", "direct", "narrate", "polish", "record"] as const
export type Phase = (typeof phases)[number]
export type RouteStage = Phase | "author"
export { Pair } from "./ids.ts"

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
      /** The role that asked, its work, and what it ran on: the provider beside `model`, the Hat it wore, its effort.
       *  Absent on calls stored before it, whose role and connection nothing recorded. */
      agent?: { id: string; work: string; provider?: string; hat?: string; effort?: string }
      product?: string // the theater product this call generates
      asks?: readonly Asked[] // record: the products the call asked for, as they were declared then
      mode?: TheaterMode // theater: what ran it
      // direct: the job by name ("dream": keeping the branch's notes; none: motifs). The log outlives a job: a call filed
      // under one since retired keeps the name it ran under, and a reader shows a name it does not know as it is
      task?: string
      via?: "decision"
      model?: string
      fault?: Fault
      trace?: readonly MessageTrace[]
      /** What its request left out, and why. */
      omitted?: readonly OmittedItem[]
      wireError?: WireErrorInfo
      execution?: "agent"
      deliver?: "tool" // narrate's prose asked through the narrative tool (the worn hat's `deliver`)
      // under `deliver`: the delivery tool as sent (#221; absent on calls stored before it, which sent the defaults)
      tool?: { name: string; description: string; param: string }
      // under the hat's wrap (#220): `msgs` is the outer shell and `tool.description` holds the wrapped context;
      // `wrap`, present exactly then, maps it (its traces' spans and sections, raw templates stripped as in `trace`)
      wrap?: WrapTrace
      /** `"off"` when the call wrote no cache (provider cache.ts: the connection's `"off"`, a hat's wrap, or a one-shot). */
      cache?: "off"
      // narrate in a story: the recent transcript's window its history was cut to (budget.ts `WindowView`); absent on
      // calls stored before it and on an outside caller's, whose history goes as given
      window?: WindowView
    }
  | ({ kind: "change" } & Change) // the log moved: a node landed or was amended, nodes dropped, and where head is now
/** A call as an action reports it: on the stream, and filed with the node it belongs to (`Filed`). */
export type Call = Extract<Event, { kind: "call" }>
/** A free chat's model request, one per step of its tool loop (chat-session.ts): the request as sent, the reply, what
 *  it spent and why it ended; `window` on its first step, where its past was cut. */
export interface ChatCall {
  readonly kind: "call"
  readonly phase: "chat"
  readonly step: number
  readonly msgs: readonly Message[]
  /** Source spans from the PromptDocument, plus runtime messages added by later AgentCore steps. */
  readonly trace?: readonly MessageTrace[]
  /** On its first step, what the request left out, and why. */
  readonly omitted?: readonly OmittedItem[]
  readonly out: unknown
  readonly usage: Usage
  readonly ms: number
  readonly at: number
  readonly model?: string
  readonly finishReason?: string
  readonly fault?: Fault
  readonly window?: WindowView
  /** On step 0, read-only diagnostics of `<observations>` injected for retired turns. */
  readonly observations?: ChatObservationSummary
}
/** A call as a store files it with its node and the Inspector reads it back: a story's, or a free chat's. */
export type FiledCall = Call | ChatCall
/** What a commit files beside its change, in the same store write (log.ts `Store`'s meta): the calls an action reported
 *  since its last filing, under the node they belong to. A node change takes them under its node; calls no node change
 *  takes ride a node-less change (head where it is) under the node the action last reported, or the one it is about. */
export type Filed<C extends FiledCall = Call> = {
  readonly node: NodeId
  readonly calls: readonly C[]
  /** A planned, serializable AgentCore checkpoint. Chat stores write it in the same SQLite batch as the node update. */
  readonly checkpoint?: { readonly runId: string; readonly generation: number; readonly json: Schema.Json } | null
  /** A chat's: only the committing run can transfer its staged media. Never part of a node or a serialized call. */
  readonly mediaLease?: string
  /** The bodies the change's nodes name (a story's notes, a chat's blobs) and the store may not hold yet, by hash. */
  readonly bodies?: ReadonlyMap<ObjectId, string>
  /** Written beside the conversation, not by it: its place in the listing stays. */
  readonly quiet?: true
}
/** A story's persistence. Contract: one holder at a time. The store gives a story to one live session, never two at once
 *  (the server's SQLite file: one process holds it, another opens its own); opening a story turns every node a dead run
 *  left `pending` into `failed` before any action (pipeline/story.ts), sound only because no other holder can be
 *  running that turn. A store shared by live holders would need a lease per pending node instead. */
export type Store = Log.Store<Turn, Filed>
/** A product as a call asked for it: what its answer is called, how it is drawn, whose it is (layer.ts `From`) and the
 *  phase it was written in (absent on calls stored before it). */
export type Asked = Pick<Theater, "id" | "label" | "schema" | "surface"> & {
  from: string
  inputPhase?: TheaterInputPhase
}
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
import { defaultFreezeRun, sameFlags, sameRows, type RunSnapshot } from "./session-freeze.ts"
export type { RunSnapshot } from "./session-freeze.ts"

export const makeSession = ({
  card,
  rows,
  model: modelFor,
  route,
  decision: decisionFor,
  store,
  hat,
  budget: budgetOf = () => windowBudget(),
  preparePure,
  runCodeModeEffect,
  evidence,
  external,
  agents = defaultAgents,
  execution,
  freezeRun,
  revision,
  sessionId,
}: {
  /** The card: one fixed card, or its latest version read on every request (library.ts: the shelf's `prepared`), so a
   *  card edit reaches an open story with no new session. */
  card: Card | (() => PreparedCard)
  rows: () => Rows // the player's rows on this card, read on every request (library.ts)
  /** The task selects the role while the phase keeps the existing call and trace name. */
  model: (phase: Phase, onExchange?: OnExchange, task?: string, agent?: string) => Model
  /** What the settings say of a work's model without opening it (pipeline/routes.ts); none = the models are looked at. */
  route?: ModelServices["route"]
  agents?: () => ResolvedAgents
  /** The install's enabled Decision connection, resolved on demand with the caller's exchange observer. */
  decision?: (onExchange?: OnExchange) => BoundDecision | undefined
  store?: Store // the log's persistence, with the calls filed beside each node; none = in memory
  hat?: (id: string) => Hat | undefined // a role's hat by id, read per request (library.ts); none = no hat
  // the recent transcript's budget, read on every request (library.ts: the player's ceiling, so an edit is in force
  // from the next request); none: no ceiling, the whole epoch kept. Tests pass a small ceiling to cut short prose
  budget?: () => WindowBudget
  /** Optional QuickJS pure-logic compiler for inline `Card` values with `card.logic`. */
  preparePure?: (source: string) => PureInvoker
  /** Optional QuickJS Tier 1 Code Mode runner for off-stage stages. */
  runCodeModeEffect?: RunCodeModeEffect
  /** The branch's evidence and its notes' bodies; none = read off the log and what this session filed. */
  evidence?: StoryContextPort
  external?: import("./external-mcp.ts").ExternalTools
  execution?: () => StageExecution
  /** Optional Run-entry freeze hook: resolves and freezes card, rows, agents, models, routes, hats, decision, budget,
   *  and execution ONCE at the start of a Run so mid-run edits never leak into later stages. */
  freezeRun?: () => RunSnapshot
  revision?: RevisionClock
  sessionId?: string
}) => {
  const fixed = typeof card === "function" ? undefined : prepareCard(card, 0, undefined, { preparePure })
  const getPrepared = typeof card === "function" ? card : () => fixed!
  const context = contextFor(store, evidence)
  const story = storyLog(context.store, revision)
  const contextPort = context.port(() => story.held.log)
  const { held, chain, turnOf } = story
  const core = makeTurnMemoCore()
  const routes = routesOf({ model: modelFor, route })

  /** Everything one assembly decides, over the story's state. A turn freezes a `RunSnapshot` before its stream starts
   *  and keeps it through lookup, narrate, polish, record, theaters and passage; a synchronous read uses the current
   *  configuration. External MCP stays live so revoked tool grants take effect immediately. */
  const scope = (A: Assembly, snap?: RunSnapshot, budgetOverride?: () => WindowBudget, liveCard = false) => {
    const activeBudget = snap ? () => snap.budget : (budgetOverride ?? budgetOf)
    const activeAgents = snap ? () => snap.agents : agents
    const activeModel = snap ? snap.model : modelFor
    const activeRoute = snap ? snap.route : route
    const activeHat = snap ? snap.hat : hat
    const activeDecision = snap ? snap.decision : decisionFor
    const activeRoutes = snap ? routesOf({ model: activeModel, route: activeRoute }) : routes
    const activeExecution = snap
      ? () => snap.execution ?? executionOf(activeRoutes, !!runCodeModeEffect, snap.agents, !A.prepared.state.isEmpty)
      : (execution ?? (() => executionOf(activeRoutes, !!runCodeModeEffect, activeAgents(), !A.prepared.state.isEmpty)))
    const derived = derivedFor(core, A, activeBudget)
    const pipeline = pipelineFor(
      A,
      story,
      derived,
      {
        model: activeModel,
        route: activeRoute,
        decision: activeDecision,
        hat: activeHat,
        agents: activeAgents,
        ...(sessionId && { sessionId }),
      },
      {
        external,
        evidence: contextPort,
        runCodeModeEffect,
        card: liveCard ? () => getPrepared().card : () => A.prepared.card,
        execution: activeExecution,
      },
    )
    const { change } = pipeline.scene
    const views = A.prepared.views
    const moveHead = (next: Parameters<typeof held.commit>[0]) => {
      const old = held.log.head
      const result = change(held.commit(next))
      if (old === result.head || !views.some((v) => effectiveResidency(v) === "latest")) return result
      const affected = [old, result.head].filter((id): id is NodeId => id !== null && held.log.nodes.has(id))
      return { ...result, invalidated: affected }
    }

    return { ...pipeline, moveHead, ...timelineOf(A, derived, () => held.log) }
  }
  let cachedAssembly:
    | {
        prepared: PreparedCard
        rows: Rows
        onFlags: readonly (boolean | undefined)[] | undefined
        value: Assembly
        scope?: ReturnType<typeof scope>
      }
    | undefined
  /** The request's assembly: the card's latest version under the player's rows as they stand now. */
  const assembly = (r: Rows = rows(), prepared: PreparedCard = getPrepared()) => {
    const flags = prepared === fixed ? fixed.card.theaters : undefined
    if (
      cachedAssembly &&
      cachedAssembly.prepared === prepared &&
      (prepared !== fixed || sameFlags(cachedAssembly.onFlags, flags)) &&
      sameRows(cachedAssembly.rows, r)
    ) {
      cachedAssembly.rows = { ...r }
      return cachedAssembly.value
    }
    const snap = { ...r }
    const value = assemble(prepared, snap)
    cachedAssembly = { prepared, rows: snap, onFlags: flags?.map((t) => t.on), value }
    return value
  }
  const now = () => {
    const A = assembly()
    if (cachedAssembly?.value === A) return (cachedAssembly.scope ??= scope(A))
    return scope(A)
  }
  /** Freeze a single coherent snapshot for one Run (all stages inside the Run see the exact same config). */
  const openRunSnapshot = (): RunSnapshot =>
    freezeRun
      ? freezeRun()
      : defaultFreezeRun({
          prepared: getPrepared(),
          rows: rows(),
          agents: agents(),
          model: modelFor,
          route,
          hat,
          decision: decisionFor,
          budget: budgetOf(),
          execution: execution?.(),
        })
  const openRun = () => {
    const snap = openRunSnapshot()
    return scope(assembly(snap.rows, snap.prepared), snap)
  }

  const { act, previewAct } = actsFor(
    now,
    () => getPrepared().logic,
    () => held.log,
    chain,
  )
  const { note, setNote, forgetNote } = notesFor(now, chain, contextPort)
  return {
    /** The story's one write: a command (session-command.ts), its stream (perform.ts). One that may reach a model
     *  freezes its Run config once at entry. */
    perform: performer({ now, openRun, story, act, setNote, forgetNote }),
    note,
    context: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).context(),
    /** Resource snapshots currently resident on the path at `nodeId` (permanent and in-window deliveries). */
    resident: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).resident(),
    activeContext: (nodeId: NodeId | null): ActiveContextView => {
      if (nodeId !== null && !held.log.nodes.has(nodeId)) throw new Rejected({ message: "no node " + nodeId })
      const S = now()
      const here = S.derived.at(chain(nodeId))
      return {
        state: S.scene.compiledState.visibleState(here.state),
        derived: here.derived,
        playerCatalog: here.playerCatalog(),
      }
    },
    projectTimeline: (n: Node): TimelineNode => now().toTimeline(n),
    projectTimelineChange: (node?: Node, invalidated?: readonly NodeId[]) =>
      !node && !invalidated?.length ? {} : now().projectChange(node, invalidated),
    timelineNode: (id: NodeId): TimelineNode => {
      const S = now()
      return S.toTimeline(S.derived.at(chain(id)).node(false))
    },
    /** Every node, and where the story stands: its head, its revision, whether it is empty (api.ts `TimelineSnapshot`).
     *  With `since`, only the nodes the background has written after it (revision.ts `content`), where that can be told. */
    timeline: (since?: number): TimelineSnapshot => {
      const S = now()
      const written = since === undefined ? undefined : story.content.since(since)
      return {
        nodes: S.timelineNodes(written?.filter((id) => held.log.nodes.has(id))),
        head: held.log.head,
        next: held.log.next,
        empty: S.emptyStory(),
        revision: story.revision(),
        contentRevision: story.content.now(),
      }
    },
    revision: story.revision, // the revision the story stands at (revision.ts)
    contentRevision: story.content.now, // how far the background's own writes have got (revision.ts `content`)
    timelineTag: story.tag, // what a stored copy of `timeline` is good for
    detail: (id: NodeId, calls?: readonly Call[]) => {
      const S = now()
      const path = chain(id)
      const at = S.derived.at(path)
      const before = S.derived.at(path.slice(0, -1))
      const node = path.at(-1)!
      const nodeCalls = calls ?? story.callsOf(id)
      const narrateCall = nodeCalls?.findLast((c) => c.phase === "narrate" && !c.fault)
      const chronicle = narrateCall
        ? chronicleFromCall(narrateCall, path.slice(0, -1))
        : before.chronicle(node.boundary)
      const detail = turnDetail(
        at.node(false),
        before.state,
        S.scene.compiledState,
        at.notes(),
        freshTurns(path).length,
        activeKnotViews(S.scene.card.storybook, at.activeKnots(), S.scene.layer.names, at.context()),
        chronicle,
      )
      const recalledHistory = node.recalledHistorySnapshot ?? recalledTurns(path, node.recalledHistory)
      return { ...detail, ...(recalledHistory.length && { recalledHistory }) }
    },
    node: (id: NodeId): Node => now().scene.project(turnOf(id)),
    /** Complete in-process snapshot for runtime consumers; HTTP uses timeline(). */
    snapshot: (): Log.Snapshot<Node> => {
      const S = now()
      return { nodes: [...held.log.nodes.values()].map(S.scene.project), head: held.log.head, next: held.log.next }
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
      const snap = openRunSnapshot()
      const A = assembly(snap.rows, snap.prepared)
      return scope(A, snap).prepareMotifs(id, () => active() && now().planAt(id).offstage)
    },
    /** The plan a line at the head would freeze (plans.ts `ahead`) and the window it stands on (derived.ts
     *  `window`), under the rows and the budget the caller read. */
    standing: (
      r: Rows,
      budget: WindowBudget,
      overrides?: {
        readonly agents?: ResolvedAgents
        readonly execution?: StageExecution
        readonly route?: ModelServices["route"]
      },
    ) => {
      const A = assembly(r)
      const S = overrides
        ? scope(A, {
            prepared: A.prepared,
            rows: r,
            agents: overrides.agents ?? agents(),
            model: modelFor,
            route: overrides.route ?? route,
            hat,
            decision: decisionFor,
            budget,
            ...(overrides.execution && { execution: overrides.execution }),
          })
        : scope(A, undefined, () => budget)
      return { ...S.ahead(held.log.head), window: S.derived.at(chain(held.log.head)).window().view }
    },
    /** The plan as it stands at a landed node, for the work that follows it outside its turn (plans.ts `planAt`): its
     *  `offstage` opens motifs there, its `dream` the story's own dreams. */
    planAt: (id: NodeId) => now().planAt(id),
    /** Keeps the branch's notes up to `id` (pipeline/stages/dreamer.ts); none when there is nothing to do there. */
    prepareDream: (id: NodeId, asked?: boolean): Events | undefined => {
      const snap = openRunSnapshot()
      return scope(assembly(snap.rows, snap.prepared), snap, undefined, true).prepareDream(id, asked)
    },
    /** A view's `previewAct`: the move `act` would make now, nothing written (session-act.ts). */
    previewAct,
    /** One attachment taken off a node, its words kept; undefined when the node has no such attachment. */
    stripAttachment: (
      id: NodeId,
      hash: string,
    ): { readonly node: TimelineNode; readonly revision: Revision } | undefined => {
      const written = detach(held.log, id, hash)
      if (!written) return undefined
      const { revision } = held.commit(written)
      const S = now()
      return { node: S.toTimeline(S.derived.at(chain(id)).node(false)), revision }
    },
  }
}
export type Session = ReturnType<typeof makeSession>
