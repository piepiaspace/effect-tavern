import { HatId, ModelId, NodeId, ProductId, ProviderId, ResourceId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
// A session: one card, the player's rows (layer.ts), one connection, one log tree. Its interface is the crossing protocol the
// client speaks: player actions in (each returns the stream of events it causes, ending with the node), node
// projections out. The in-process callers (test/loop.test.ts, test/live.ts) and the wire adapter cross the same seam.
//
// One turn, wiring §9/§10 (beats), §13 (brief, guardrail), §14 (layered lore), §17 (record, views), §18 (head).
// Order: lookup → decide/settle (one beat at most) → gate → direct → narrate → check → polish → record ∥ theater →
// passage (docs/turn-pipeline-sdd-brief.md). The gate runs AFTER settlement because a window can depend on what this
// turn produced (the sword cut exposes the tattoo). The node lands the moment narrate has prose; every stage after it
// commits its outcome on the node (stage-state.ts: committed, failed, skipped; never progress), so a later stage that
// fails costs the prose nothing. lookup and direct degrade in place; decide does not (a failed decide lands nothing).
// check is a pure verdict; when the first draft broke a guard rule or missed a MUST, the pipeline narrates once more
// and the rewrite lands as the first draft's sibling (`sibling: "rewrite"`), the first draft kept as the version
// before it. Polish (src/polish.ts) is a call only when code found lexicon hits in the prose; it rewrites those
// sentences alone, keeps the narrator's prose as `rawProse`, and its output is not checked again (#63): a deliberate
// saving of one call, taken because the rewrite is confined to the hit sentences outside dialogue, the question asks
// for the same sentence said plainly, and a blank answer keeps the sentence (polish.ts `splice`). The verdict on the
// node is check's, on the prose before polish; a rewrite that drops a clue's wording or brushes a guard rule is the price.
// record uses an attempt-local transaction; lookup uses native read-only tools and revisioned context snapshots.
// Truncation: a narrate that finishes with "length" is re-asked once with the partial as a trailing assistant message
// when the connection declares `prefill`; the turn records the concatenation once. Current Claude rejects the prefix
// (docs/provider-reading.md §7), so on such connections the partial stands and recovery is still undecided.
// Compression (§17.3/§18.4): before each narrate, fold the leading turns in blocks; the summary is a cached code fold,
// nodes are untouched, and lore dedupe keeps working because deliveries live on the nodes, not in the view.
// Player actions on a node, each with its landing in the log tree (docs/card-reading-2.md §8 item 8): `swipe` and
// `reword` (a sibling, from lookup / from narrate), `edit` (a sibling carrying the player's prose, landed at once, check
// and record run over it), `setField` (effects on the node, folded last), `runStage` / `skipStage` (one stage of any
// node run again or declined: a stage that changes what the turns after it fold from folds them again before it commits,
// as `setField` does, and says them invalidated). Nothing a stage left on the line holds a later turn back: a failed
// record or passage is its node's outcome, retried, skipped or passed by. An option is not an action either: the
// client fills the box with it and the player sends it as an act. Entry invocations ride on that input.
// "Continue" is not a kind: with no output cap the model ends where it ends, and "go on" is an note turn. A run listens
// to one inbound signal (pipeline/signal.ts). Stop ends the whole run wherever it is: before any node, nothing is
// written (the server interrupts the action: "withdrawn"); once prose streams, narrate halts where it is and the node
// lands with `end: "stopped"`, and nothing after it runs (no check, no record: the player said stop); in any later
// stage the stage is cut and the node stays as its last commit left it. A skip aimed at a running stage cuts that stage
// alone, which is written `skipped`, and the run goes on. An interrupt, an abort or a crash writes no node state.
// Cache (docs/provider-reading.md §6 item 3): three breakpoints, where the request stops being byte-stable across turns:
// the end of the head (the connection's TTL: 1h for a person), the folded summary, and the last history message
// before this turn's input. The transcript is append-only, so everything before the input is a cached read next turn;
// no padding for the model's minimum prefix, which a head plus one turn crosses on its own.
// Events: `stage` when a stage begins (narrate's names where its prose streams, `DraftTarget`), `delta` for each
// narrate part as it streams, `call` when a call returns (the request, the answer, the cost: what the inspector
// shows), `change` when a node is saved or amended.
// Errors: on the stream, a model failure is a `ModelError` and an action the story's state refuses now (empty input, a
// terminal parent, a stage that cannot run on that node now, an id not invocable
// here) is a `Rejected`. A stage that fails after the node landed is an outcome on the node, not a failed stream. An action the session refuses before any stream starts (an unknown product, a field outside its range) is
// thrown from the call itself.
// Named input is stored at submission. Siblings reuse the original input unless the player supplies new text.
import { timelineNode, turnDetail, type ActiveContextView, type TimelineNode } from "./projection.ts"
import {
  catalogBlock,
  fedResources,
  contextLookup,
  turnDeliveries,
  freeze,
  latest,
  loreResource,
  uniqueDeliveries,
  type DeliverySnapshot,
} from "./context.ts"
import {
  blocked,
  decide,
  readFault,
  type OnExchange,
  type Exchange,
  object,
  runStageTools,
  ModelError,
  modelError,
  streamed,
  type Message,
  type Model,
  type Part,
  type Usage,
  type StageEvent,
  type StageOptions,
  type DecisionModel,
  type Question,
  type Fault,
} from "@effect-tavern/provider"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Effect_, type Beat, type Card, type Greeting, type State } from "./card.ts"
import { holds, expandState, type State as Paths } from "./cond.ts"
import { derivedFor, makeTurnMemoCore, type Node } from "./derived.ts"
import { staged, type Hat } from "./fragment.ts"
import { policyFor, type Policy } from "./history.ts"
import { textOf as proseOf, type Brief, type Input, type Turn as TurnOf } from "./journal.ts"
import {
  PostStageId,
  PatchStageId,
  setStage,
  type SiblingKind,
  type StageKey,
  type StageMap,
  type StageRecord,
} from "./stage-state.ts"
import { guard, skippable, unsignalled, untilStop, type Guarded, type TurnSignal } from "./pipeline/signal.ts"
import { polishedTo, recordedTo, unpolished, unrecordedTo } from "./pipeline/outcome.ts"
import * as Log from "./log.ts"
import { shown, checkBackground, type Resolved, type Rows } from "./layer.ts"
import type { Disclosure } from "./lore.ts"
import { assemble, prepareCard, preparedOf, type Assembly, type PreparedCard } from "./assembly.ts"
import { residency, viewMount } from "./view-shell.ts"
import { displayedImages, viewBindings } from "./view-bindings.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import { lines, expand, expandInput } from "./names.ts"
import { marked, scan, splice } from "./polish.ts"
import { prepareHat, prepareNarrate, stripTraceRawText } from "./preview.ts"
import { request, worldBlock, type Ask, type DetailedRequest, type Told } from "./request.ts"
import type { MessageTrace, WireErrorInfo, WrapTrace } from "./trace.ts"
import { checkQuestions, checkVerdict, lookupQuestions, lookupSelect, type Line } from "./decision.ts"
import { cap, shapeSchema, withCatalogs, askedAt, productAsks, type Product } from "./product.ts"
import { recordTransaction, worldEffects, worldValue, type RecordResult, type WorldState } from "./world.ts"

export type Turn = TurnOf<Beat>
export const phases = ["lookup", "decide", "direct", "narrate", "check", "polish", "record"] as const
export type Phase = (typeof phases)[number]
export const hatPhases = ["narrate", "check", "polish", "record"] as const
export type HatPhase = (typeof hatPhases)[number]
export const Pair = Schema.Struct({ provider: ProviderId, model: ModelId })
export const Routing = Schema.Struct({
  default: Schema.optionalKey(Pair),
  hat: Schema.optionalKey(HatId),
  foldThreshold: Schema.optionalKey(Schema.Number),
  stages: Schema.optionalKey(
    Schema.Struct(Object.fromEntries([...phases, "author"].map((p) => [p, Schema.optionalKey(Pair)]))),
  ),
  stageHats: Schema.optionalKey(
    Schema.Struct(
      Object.fromEntries(hatPhases.map((p) => [p, Schema.optionalKey(Schema.Union([HatId, Schema.Null]))])),
    ),
  ),
})
export type Routing = {
  default?: typeof Pair.Type
  hat?: string
  foldThreshold?: number
  stages?: Partial<Record<Phase | "author", typeof Pair.Type>>
  stageHats?: Partial<Record<HatPhase, string | null>>
}
export type Pair = typeof Pair.Type

export type { Node } from "./derived.ts" // internal complete projection; clients use projection.ts
/** Where a narration's prose streams before its node lands: under `parent`, with the turn's line (a passage's has
 *  none). `replace`: the node a rewrite stands in for (its prose greys under the new one; it stays as the version
 *  before it). A narrate stage with no target goes on in the draft already open (a continuation). */
export interface DraftTarget {
  readonly parent: NodeId | null
  readonly input: Input
  readonly replace?: NodeId
}
export type Event =
  | { kind: "exchange"; phase: Phase; attempt: number; model: string; exchange: Exchange }
  | { kind: "stage"; phase: Phase; draft?: DraftTarget }
  | { kind: "delta"; part: Part }
  // `via: "decision"`: lookup's or check's pass on the decision model (`decisionPass`), not a language model call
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
    }
  | ({ kind: "change" } & Change) // the log moved: a node landed or was amended, nodes dropped, and where head is now
/** A call as an action reports it: on the stream, and filed with the node it belongs to (`Filed`). */
export type Call = Extract<Event, { kind: "call" }>
/** What a commit files beside its change, in the same store write (log.ts `Store`'s meta): the calls an action reported
 *  since its last filing, under the node they belong to. A node change takes them under its node; calls no node change
 *  takes ride a node-less change (head where it is) under the node the action last reported, or the one it is about. */
export type Filed = { readonly node: NodeId; readonly calls: readonly Call[] }
export type Store = Log.Store<Turn, Filed>
/** A product as a call asked for it: what its answer is called, how it is drawn, and whose it is (layer.ts `From`). */
export type Asked = Pick<Product, "id" | "label" | "shape" | "role" | "surface"> & { from: string }
export type TheaterMode = "auto" | "demand" | "interval"
/** An action the story's state refuses now; the message is the reason, shown as the turn's error. */
export { Rejected } from "./rejected.ts"
/** What an action's stream can fail with. */
export type TurnError = ModelError | Rejected | ConnectionError | NoModel
export type Events = Stream.Stream<Event, TurnError>
export type Change = Log.Change<Node> & { invalidated?: readonly NodeId[] }
export type { TurnSignal } from "./pipeline/signal.ts"
/** What a passage turn carries from its digest into the node it lands. */
type Transition = Partial<Pick<Turn, "boundary" | "passage" | "end" | "products" | "changes">>
type Passage = NonNullable<Card["passages"]>[number]
/** A failed stage, as its node keeps it: the reason in a line (the call, in the node's trace, has the rest). */
const failed = (e: { readonly message: string }): StageRecord => ({ status: "failed", error: e.message })
/** `take`: the calls reported since the last take, for the action's next commit to file. */
type Emit = ((e: Event) => Effect.Effect<void>) & {
  observe: (phase: Phase) => OnExchange
  take: () => Call[]
  /** Whether the run is stopped, read at once (`TurnSignal.stopped`). */
  stopped: () => boolean
}
/** `M` refusing every request once `stopped()`: the request never leaves. The refusal fails the stage's call, which
 *  the Stop has already cut (signal.ts `guard` reads a failure after a Stop as the Stop). */
const unlessStopped = (M: Model, stopped: () => boolean): Model => {
  const sdk = M.model
  if (typeof sdk !== "object") return M
  const refuse = () => Promise.reject(new Error("the run was stopped"))
  const generate = sdk.doGenerate.bind(sdk) as (o: unknown) => Promise<unknown>
  const stream = sdk.doStream.bind(sdk) as (o: unknown) => Promise<unknown>
  const model: unknown = Object.assign(Object.create(sdk), {
    doGenerate: (o: unknown) => (stopped() ? refuse() : generate(o)),
    doStream: (o: unknown) => (stopped() ? refuse() : stream(o)),
  })
  return { ...M, model: model as typeof sdk }
}
const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
/** A model's own id (ai-sdk's `modelId`), for the call's report; none when it carries none. */
const nameOf = (m: unknown): string | undefined => {
  const id = typeof m === "object" && m !== null ? (m as { modelId?: unknown }).modelId : m
  return typeof id === "string" && id ? id : undefined
}
/** The `call` a failed call reports before the stream fails: what it asked, nothing back (or any HTTP-200 partial), the fault. */
const failedCall = (
  phase: Phase,
  msgs: readonly Message[],
  model: string | undefined,
  t0: number,
  e: unknown,
  meta?: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo; out?: unknown; usage?: Usage } & DeliveryMeta,
) => {
  const errMeta = e instanceof ModelError ? e : undefined
  return {
    kind: "call",
    phase,
    msgs,
    out: meta?.out ?? errMeta?.partial,
    usage: meta?.usage ?? errMeta?.usage ?? NO_USAGE,
    at: t0,
    ms: Date.now() - t0,
    ...(model && { model }),
    ...(meta?.trace && { trace: meta.trace }),
    ...(meta?.wireError && { wireError: meta.wireError }),
    ...(meta?.deliver && { deliver: meta.deliver }),
    ...(meta?.tool && { tool: meta.tool }),
    ...(meta?.wrap && { wrap: meta.wrap }),
    fault: readFault(e),
  } satisfies Event
}

/** What a record call reports of what it asked. */
type AskMeta = Pick<Extract<Event, { kind: "call" }>, "product" | "asks" | "mode">
/** What a narrate call under tool delivery reports beside its messages: the tool as sent, and the wrap when it wrapped. */
type DeliveryMeta = Partial<Pick<Extract<Event, { kind: "call" }>, "deliver" | "tool" | "wrap">>

/** The call options a narrate request's hat asks for: the delivery tool as request.ts resolved it. */
const narrativeDelivery = (hat: Hat | undefined, req: Pick<DetailedRequest, "tool">) =>
  hat?.deliver === "tool"
    ? {
        deliver: "tool" as const,
        toolChoice: hat.toolChoice,
        ...(req.tool && {
          deliverTool: { name: req.tool.name, description: req.tool.description, param: req.tool.param },
        }),
      }
    : undefined
const deliveryMeta = (
  delivery: ReturnType<typeof narrativeDelivery>,
  req: Pick<DetailedRequest, "wrap">,
): DeliveryMeta | undefined =>
  delivery && {
    deliver: "tool",
    ...(delivery.deliverTool && { tool: delivery.deliverTool }),
    ...(req.wrap && {
      wrap: {
        traces: stripTraceRawText(req.wrap.traces),
        sections: req.wrap.sections,
        context: req.wrap.context,
      },
    }),
  }

const checkDeliver = (delivery: ReturnType<typeof narrativeDelivery>, M: Model, msgs: readonly Message[]) => {
  if (!delivery) return undefined
  if (M.tools === false)
    return modelError(new Error("hat deliver: tool requires native tool calling on this connection"))
  if (msgs.at(-1)?.role === "assistant")
    return modelError(new Error("hat deliver: tool cannot end in an assistant prefill"))
  return undefined
}

const contentFilterError = (r: { text: string; rawFinishReason?: string }, model: string | undefined): ModelError => {
  const reason = r.rawFinishReason ? `content-filter (${r.rawFinishReason})` : "content-filter"
  const where = r.text.length > 0 ? `output cut off after ${r.text.length} chars` : "output blocked empty"
  const message = `narrate blocked by ${reason}: ${where}`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

const emptyReplyError = (
  r: {
    finishReason: string
    rawFinishReason?: string
    parts: readonly { type: string; text: string }[]
    reasoning?: string
  },
  model: string | undefined,
): ModelError => {
  const finish = r.rawFinishReason ? `${r.finishReason} (${r.rawFinishReason})` : r.finishReason
  const hasReasoning = r.parts.some((p) => p.type === "reasoning" && p.text.length > 0) || Boolean(r.reasoning)
  const detail = hasReasoning ? "reasoning returned with no prose" : "0 prose chars"
  const message = `empty reply from upstream (finishReason: ${finish}; ${detail})`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

const BriefOf = (open: readonly string[]) =>
  Schema.Struct({
    must: Schema.Array(Schema.Literals(open)),
    may: Schema.Array(Schema.Literals(open)),
    tone: Schema.String,
  })
// An empty enum has no JSON-schema type (Anthropic rejects it, verified live), so a question with no options is not asked.
const Check = (open: readonly string[], rules: readonly string[]) => {
  const fired = { fired: Schema.Array(Schema.Literals(open)) }
  const violated = { violated: Schema.Array(Schema.Literals(rules)) }
  return open.length && rules.length
    ? Schema.Struct({ ...fired, ...violated })
    : open.length
      ? Schema.Struct(fired)
      : Schema.Struct(violated)
}

/** Runs an action's stream and gives back the node it ended with. */
export const outcome = <E>(events: Stream.Stream<Event, E>): Effect.Effect<Turn, E> =>
  Stream.runLast(events.pipe(Stream.filter((event) => event.kind === "change"))).pipe(
    Effect.map((last) => {
      if (last._tag === "None" || last.value.kind !== "change" || !last.value.node)
        throw new Error("action ended without a node")
      return last.value.node.turn
    }),
  )
/** The events an action causes, as a stream: the body runs forked, emitting as it goes; the stream ends when it does.
 *  A defect in the body (an invalid action found mid-turn, such as an unavailable invocation) fails the stream too;
 *  swallowing it would leave the stream open forever. The calls it reports are kept for its commits to file (`take`);
 *  whatever none took goes to `rest` as the body exits, however it exits (an interrupt too), with the last node the
 *  stream reported. */
const emitting = (
  body: (emit: Emit) => Effect.Effect<unknown, TurnError>,
  rest: (calls: readonly Call[], last: NodeId | undefined) => void,
  signal: TurnSignal = unsignalled(),
): Events =>
  Stream.callback<Event, TurnError>((q) => {
    let serial = 0
    const calls: Call[] = []
    let last: NodeId | undefined
    const observe = (phase: Phase): OnExchange => {
      let attempt = 0
      return (exchange, model) => {
        if (exchange.kind === "request") attempt = ++serial
        Queue.offerUnsafe(q, { kind: "exchange", phase, attempt, model, exchange })
      }
    }
    const emit = Object.assign(
      (e: Event) =>
        Effect.suspend(() => {
          if (e.kind === "call") calls.push(e)
          else if (e.kind === "change" && e.node) last = e.node.id
          return Effect.asVoid(Queue.offer(q, e))
        }),
      { observe, take: () => calls.splice(0), stopped: signal.stopped },
    )
    return Effect.exit(body(emit).pipe(Effect.ensuring(Effect.sync(() => rest(calls.splice(0), last))))).pipe(
      Effect.andThen((x) => (x._tag === "Success" ? Queue.end(q) : Queue.failCause(q, x.cause))),
    )
  })

/** What a client draws a card by (server GET /card, GET /cards/<id>): read off the Card and the player's rows alone, so
 *  the card page opens before any story of the card exists. Not the card: fragment bodies, guard lines and lore stay on
 *  the server (a ban is a prompt, to a player too). `layer` is the one merge (layer.ts), including visible product wording:
 *  a client merges nothing. */
export const cardView = (card: Card | PreparedCard, rows: Rows = {}) => {
  const a = assemble(preparedOf(card), rows)
  const { prepared } = a
  const c = prepared.card
  return {
    meta: prepared.meta,
    greetings: prepared.greetings,
    rules: c.rules,
    fiction: prepared.fiction,
    catalogs: a.catalogs.length ? a.catalogs : c.catalogs, // attachments by id as declared: a gallery draws them, a reader resolves a node's id
    ...(prepared.views.length && { views: prepared.views }),
    ...(c.media !== undefined && { media: c.media }),
    layer: shown(a.resolved),
    timelineKey: a.timelineKey,
  }
}

export const makeSession = ({
  card,
  rows,
  model: modelFor,
  decision: decisionFor,
  store,
  hat,
  policy: P = policyFor(),
  seed = 0,
}: {
  seed?: number // initial deterministic beat seed for offline scenarios
  /** The card: one fixed card, or its latest version read on every request (library.ts: the shelf's `prepared`), so a
   *  card edit reaches an open story with no new session. */
  card: Card | (() => PreparedCard)
  rows: () => Rows // the player's rows on this card, read on every request (library.ts)
  /** The model each stage runs on (provider `bind`), asked on every call like `hat`: the library's routing, in force
   *  from the next request. lookup and check can take a light model; record answers readouts (state judgement), not
   *  pure extraction: never route it down by default. */
  model: (phase: Phase, onExchange?: OnExchange) => Model
  /** The decision model, read per check like `model` (library.ts: the saved config when enabled); none = check runs on
   *  its language model alone. A throw here (a config missing its key) is a failed fast pass, not a failed turn. */
  decision?: (onExchange?: OnExchange) => DecisionModel | undefined
  store?: Store // the log's persistence, with the calls filed beside each node; none = in memory
  hat?: (id: string) => Hat | undefined // a connection's hat by id, read per request (library.ts); none = no hat
  // the fold boundary, a value or read on every fold (library.ts: the narrate model's window, so a routing edit is in
  // force from the next request); tests pass a small budget to fold short scripted prose
  policy?: Policy | (() => Policy)
}) => {
  const fixed = typeof card === "function" ? undefined : prepareCard(card, 0)
  const getPrepared = typeof card === "function" ? card : () => fixed!
  // The story's state, whatever card and rows a request stands on: the log, the beat seed and the memo core. What runs
  // now is the running action's alone. Everything else belongs to one request's assembly (`scope` below).
  const held = Log.hold<Turn, Filed>(store)
  for (const t of held.log.nodes.values()) {
    if (!t.changes || !t.deliveries || !t.opportunities)
      throw new Error(
        "unsupported story format (requires transactions and delivery snapshots); export or migrate it before opening",
      )
    if ("settlementStatus" in t || "passageStatus" in t)
      throw new Error(
        "unsupported story format (settlement fields from before stage outcomes); migrate it before opening",
      )
  }
  const chain = (id: NodeId | null) => Log.chain(held.log, id)
  const turnOf = (id: NodeId) => Log.get(held.log, id)
  /** An action's node change, with every call the action reported since its last filing filed under that node in the
   *  same store write. A commit that is not the running action's (a skip, a field set, a checkout, a drop) goes to
   *  `held.commit` itself and takes no action's calls. */
  const commit = (emit: Emit, written: Log.Written<Turn>) => {
    const node = written[1].node
    const calls = node ? emit.take() : []
    return held.commit(written, node && calls.length ? { node: node.id, calls } : undefined)
  }
  /** Calls no node change took, filed under `at` with a node-less change (head where it is): nothing on the stream. A
   *  node no longer in the log files nothing; the store files nothing under a node its rows no longer hold (a late
   *  finalizer after its story was removed). */
  const file = (at: NodeId | undefined, calls: readonly Call[]) => {
    if (at === undefined || !calls.length || !held.log.nodes.has(at)) return
    held.commit([held.log, { head: held.log.head }], { node: at, calls })
  }
  /** What an action files of the calls left when it exits: under the last node its stream reported, or else `named`,
   *  the node the action is about (a stage run on it). A turn that failed before any node landed files
   *  nothing: its calls stay in the logbook's file. */
  const rest =
    (named?: NodeId) =>
    (calls: readonly Call[], last: NodeId | undefined): void =>
      file(last ?? named, calls)
  let seeds = [...held.log.nodes.values()].reduce((n, t) => t.beats.reduce((n, b) => Math.max(n, b.seed), n), seed)
  let policy: Policy | undefined // one read for a synchronous snapshot; never retained across requests
  const policyOf = () => (typeof P === "function" ? P() : P)
  const core = makeTurnMemoCore()

  /** Everything one assembly decides, over the story's state. A turn takes one before its stream starts and keeps it
   *  through record, its theaters and its passage; a synchronous read takes one per call. */
  const scope = (A: Assembly) => {
    const { prepared } = A
    const card = prepared.card
    const rpg = prepared.rpg
    const views = prepared.views
    const layer = () => A.resolved
    const layerTrace = () => A.trace
    const packNames = () => A.packNames
    const catalogs = () => A.catalogs
    const L = () => A.lore
    /** The card's own text with the names in force: a hole nothing fills stays as written (names.ts). */
    const named = (text: string) => expand(text, layer().names)
    const products = () => layer().products
    /** The products of a record call as they are declared now, for its report. */
    const askedOf = (picks: readonly Pick<Product, "id">[]): Asked[] =>
      products()
        .filter((p) => picks.some((x) => x.id === p.id))
        .map(({ id, label, shape, role, surface, from }) => ({
          id,
          ...(label !== undefined && { label }),
          shape,
          role,
          ...(surface !== undefined && { surface }),
          from,
        }))
    // ───────── Derived facts along a path (src/derived.ts) ─────────
    const derived = derivedFor(core, A, () => policy ?? policyOf())
    type Context = ReturnType<ReturnType<typeof derived.at>["context"]>
    const project = (t: Turn): Node => derived.at(chain(t.id)).node()
    /** A committed change, projected for the wire: the node as the client sees it, the dropped ids, head. */
    const change = (c: Log.Change<Turn>): Change => ({
      head: c.head,
      ...(c.dropped && { dropped: c.dropped }),
      ...(c.node && { node: project(c.node) }),
    })

    // ───────── The document each stage reads (src/request.ts) ─────────
    /** A stage's document: the frame at this state, the input, then the stage's own ask. */
    const configured = <A>(read: () => A) =>
      Effect.try({
        try: read,
        catch: (cause) => {
          if (cause instanceof NoModel || cause instanceof ConnectionError) return cause
          throw cause
        },
      })
    /** A stage's model, which sends no request once the run is stopped: a stage cut by a Stop can be on its way to
     *  its call (a record starting beside a theater) when the Stop lands, and the call never leaves. */
    const resolveModel = (phase: Phase, emit: Emit, about?: AskMeta) =>
      configured(() => modelFor(phase, emit.observe(phase))).pipe(
        Effect.tapError((e) => emit({ ...failedCall(phase, [], undefined, Date.now(), e), ...about })),
        Effect.map((M) => unlessStopped(M, emit.stopped)),
      )
    const ask = (state: Paths, input: Input, a: Ask) => (M: Model) => {
      const resolved = layer()
      const { frame, tail } = staged(resolved, state)
      const N = resolved.names
      const worn = M.hat === undefined ? undefined : hat?.(M.hat)
      const prepHat = worn ? prepareHat(worn, N) : undefined
      return request(
        {
          hasPlayerCharacter: card.hasPlayerCharacter,
          frame,
          tail,
          input,
        },
        a,
        {
          reasoningBack: M.reasoningBack,
          ttl: M.ttl,
          ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
        },
      )
    }

    // ───────── Calls, each announced before and reported after ─────────
    const obj = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
      emit: Emit,
      phase: Phase,
      schema: S,
      messages: (model: Model) => Message[],
      about?: AskMeta,
    ) =>
      Effect.gen(function* () {
        yield* emit({ kind: "stage", phase })
        const t0 = Date.now()
        const M = yield* resolveModel(phase, emit, about)
        const msgs = messages(M)
        // effort and the output ceiling are the bound model entry's own: the harness names neither (an unset one sends
        // nothing), since a thinking model's reasoning counts against any ceiling the harness would pick
        const model = nameOf(M.model)
        const r = yield* object(M, schema, msgs, {
          name: phase,
          effort: M.effort,
          maxOutputTokens: M.maxOutputTokens,
        }).pipe(
          Effect.tapError((e) => emit({ ...failedCall(phase, msgs, model, t0, e), ...about })),
          // cut by a Stop or a skip: the call is still the node's, said cancelled
          Effect.onInterrupt(() =>
            emit({
              kind: "call",
              phase,
              msgs,
              ...about,
              out: { status: "cancelled" },
              usage: NO_USAGE,
              at: t0,
              ms: Date.now() - t0,
              ...(model && { model }),
            }),
          ),
        )
        yield* emit({
          kind: "call",
          phase,
          msgs,
          ...about,
          out: r.value,
          usage: r.usage,
          at: t0,
          ms: Date.now() - t0,
          ...(model && { model }),
        })
        return r.value
      })

    /** The decision pass of one stage (decision.ts builds the questions): none (`undefined`, no row) when there is no
     *  decision model; otherwise the stage event, the call, and one trace row `{lines, verdict, error?, delivered?}`.
     *  `read` turns the answers into the lines and, when they settle the stage, its value; `undefined` back (a failed
     *  or blocked call, a config that threw, an answer that does not settle) hands the stage to its language model. */
    const decisionPass = <V>(
      emit: Emit,
      phase: "lookup" | "check",
      state: string,
      questions: Record<string, Question>,
      read: (answers: Readonly<Record<string, unknown>>) => { lines: Line[]; value?: V; delivered?: string[] },
    ) =>
      Effect.gen(function* () {
        const config = yield* Effect.result(configured(() => decisionFor?.(emit.observe(phase))))
        const M = config._tag === "Success" ? config.success : undefined
        const error = config._tag === "Failure" ? config.failure.message : undefined
        const fault = config._tag === "Failure" ? readFault(config.failure) : undefined
        if (!M && error === undefined) return undefined
        yield* emit({ kind: "stage", phase })
        const t0 = Date.now()
        const r = M
          ? yield* decide(M, state, questions, { maxRetries: 0 }).pipe(
              Effect.match({
                onSuccess: (ok) => ({ ok }),
                onFailure: (e) => ({ error: blocked(e) ? `blocked:${blocked(e)}` : e.message, fault: readFault(e) }),
              }),
            )
          : { error: error ?? "", fault }
        const v = "ok" in r ? read(r.ok.answers) : undefined
        const model = nameOf(M)
        yield* emit({
          kind: "call",
          phase,
          via: "decision",
          msgs: [{ role: "user", content: state }],
          out: {
            lines: v?.lines ?? [],
            verdict: v?.value !== undefined ? "pass" : "escalate",
            ...("error" in r && { error: r.error }),
            ...(v?.delivered && { delivered: v.delivered }),
          },
          usage: "ok" in r ? r.ok.usage : NO_USAGE,
          at: t0,
          ms: Date.now() - t0,
          ...(model && { model }),
          ...("fault" in r && r.fault && { fault: r.fault }),
        })
        return v?.value
      })

    /** Both native stages report the full SDK tool trace, including cancellation. */
    const native = (
      emit: Emit,
      phase: "lookup" | "record",
      messages: (model: Model) => Message[],
      options: StageOptions,
      about?: AskMeta,
    ) =>
      Effect.gen(function* () {
        yield* emit({ kind: "stage", phase })
        const started = Date.now()
        const events: StageEvent[] = []
        let reported = false
        const M = yield* resolveModel(phase, emit, about)
        const msgs = messages(M)
        const model = nameOf(M.model)
        const report = (out: object, usage: Usage, fault?: Fault) =>
          Effect.gen(function* () {
            reported = true
            yield* emit({
              kind: "call",
              phase,
              msgs,
              ...about,
              out: { ...out, budget: options.budget },
              usage,
              at: started,
              ms: Date.now() - started,
              ...(model && { model }),
              ...(fault && { fault }),
            })
          })
        return yield* runStageTools(M, msgs, { ...options, onEvent: (e) => events.push(e) }).pipe(
          Effect.tap((r) => report(r, r.usage)),
          Effect.tapError((e) =>
            report({ status: "failed", message: e.message, trace: e.trace }, e.usage, readFault(e)),
          ),
          Effect.mapError((e) => new ModelError({ message: e.message, cause: e })),
          Effect.ensuring(
            Effect.suspend(() =>
              reported
                ? Effect.void
                : report({ status: "cancelled", events }, events.findLast((e) => e.kind === "end")?.usage ?? NO_USAGE),
            ),
          ),
        )
      })

    const sceneRequest = (
      picks: readonly Product[],
      context: WorldState & Paths,
      path: readonly Turn[],
      scene: Pick<Turn, "input" | "reply" | "deliveries">,
      settlement: boolean,
      qs?: { lines: string[] },
      interval = false,
    ) => {
      const fed = derived.at(path).known(true, context.world)
      return ask(context, scene.input, {
        stage: "record",
        known: fed.known,
        current: fed.current,
        asks: productAsks(picks, context, catalogs()),
        ...(settlement && { tools: true }),
        questions: qs?.lines,
        prose: interval ? "" : proseOf(scene.reply),
        ...(interval && { history: derived.at(path).history() }),
      })
    }

    const record = (
      emit: Emit,
      picks: readonly Product[],
      context: WorldState & Paths,
      path: readonly Turn[],
      state: State,
      scene: Pick<Turn, "input" | "reply" | "deliveries">,
      qs?: { schema: Schema.Top; lines: string[] }, // readouts on the post-settlement state, when the card declares any
      interval = false,
    ) =>
      Effect.gen(function* () {
        if (!picks.length && !qs) return { changes: [], products: {}, answers: {} } satisfies RecordResult
        const tx = recordTransaction(
          picks.map((p) => ({ ...p, text: expandState(p.text, context) })),
          context.world,
          qs?.schema,
          (answers, world) => {
            rpg.settleReadouts(state, answers, worldEffects(products(), catalogs(), world).write)
          },
          undefined,
          { catalogs: catalogs(), state: context },
        )
        const msgs = sceneRequest(picks, context, path, scene, true, qs, interval)
        const result = yield* native(
          emit,
          "record",
          msgs,
          {
            tools: tx.tools,
            completion: { tool: "finish_record" },
            // no per-step cap: reasoning counts as output, and the total already bounds a runaway
            budget: { maxSteps: 8, maxTotalOutputTokens: 16384, timeoutMs: 120000 },
            call: { name: "record" },
          },
          { asks: askedOf(picks) },
        )
        if (result.status !== "completed")
          return yield* Effect.fail(
            new ModelError({ message: `record budget exhausted: ${result.reason}`, cause: result }),
          )
        return result.value as RecordResult
      })

    // An ungenerated passage contributes its digest and boundary to derived context, never to the transcript or log.
    const passageView = (path: readonly Turn[], seed: Partial<Turn>): readonly Turn[] => [
      ...path,
      {
        id: held.log.next,
        parent: path.at(-1)?.id ?? null,
        input: { text: "" },
        read: [],
        deliveries: [],
        opportunities: [],
        beats: [],
        answers: {},
        end: "end",
        brief: { must: [], may: [] },
        reply: [],
        fired: [],
        violated: [],
        boundary: seed.boundary,
        products: seed.products ?? {},
        changes: seed.changes ?? [],
      },
    ]

    // ───────── The turn ─────────
    const sceneContext = (path: readonly Turn[], node: Turn) => {
      const view = node.passageSeed ? passageView(path, { ...node.passageSeed, boundary: node.boundary }) : path
      const pre = derived.at(path).settle(node).pre
      const context = derived.at(view).context(pre.fields, pre.world)
      return { view, pre: pre.fields, context }
    }
    const recordWork = (path: readonly Turn[], node: Turn) => {
      const { view, pre, context } = sceneContext(path, node)
      const picks = askedAt(
        products().filter((p) => p.role !== "theater"),
        context,
      )
      const names = layer().names
      const schema = rpg.readoutSchema(pre, names, context)
      return {
        view,
        pre,
        context,
        picks: withCatalogs(picks, catalogs(), context),
        theaters: products().filter((p) => p.role === "theater" && p.on && p.trigger !== "demand"),
        questions: schema ? { schema, lines: rpg.questions(pre, names, context) } : undefined,
      }
    }
    const theater = (
      emit: Emit,
      product: Product,
      scene: Pick<Turn, "input" | "reply" | "deliveries">,
      { view, context }: Pick<ReturnType<typeof sceneContext>, "view" | "context">,
      mode: TheaterMode,
    ) =>
      Effect.gen(function* () {
        if (mode === "auto" && product.when && !holds(product.when, context)) return {}
        const [p] = withCatalogs([product], catalogs(), context)
        if (!p) return {}
        const msgs = sceneRequest([p], context, view, scene, false, undefined, mode === "interval")
        const schema = Schema.Struct({ [p.id]: shapeSchema(p.shape) as Schema.Codec<unknown> })
        const out = yield* obj(emit, "record", schema, msgs, { product: p.id, asks: askedOf([p]), mode })
        return { [p.id]: cap(p.shape, out[p.id]) }
      }).pipe(
        Effect.catchDefect((cause) => {
          const error = modelError(cause)
          return emit({
            ...failedCall("record", [], undefined, Date.now(), error),
            product: product.id,
            asks: askedOf([product]),
            mode,
          }).pipe(Effect.andThen(Effect.fail(error)))
        }),
      )
    /** The node's own fold and its descendants', in id order (a child after its parent), on `log`: what a commit that
     *  changes what they fold from (a record again, a verdict that fired other reveals, a field set) checks on the
     *  candidate log before it is written. A fold that throws throws here, and the caller commits nothing. The
     *  descendants come back: the nodes the commit invalidates. Their stored beats may now resolve otherwise; that is
     *  what changing a node under them means. */
    const refold = (log: Log.Log<Turn>, nodeId: NodeId): NodeId[] => {
      const inside = new Set([nodeId])
      const after: NodeId[] = []
      for (const t of [...log.nodes.values()].sort((a, b) => a.id - b.id)) {
        if (t.id !== nodeId && (t.parent === null || !inside.has(t.parent))) continue
        derived.at(Log.chain(log, t.parent)).settle(t)
        inside.add(t.id)
        if (t.id !== nodeId) after.push(t.id)
      }
      return after
    }
    const stageWrite = (node: Turn) =>
      Log.replace(held.log, { ...node, stageRevision: (turnOf(node.id).stageRevision ?? 0) + 1 })
    /** A node amended to what `reduce` makes of it as it stands now (undefined: nothing to write), committed in one
     *  synchronous step; with `fold`, only once the node and every descendant fold on the candidate log (`refold`), the
     *  descendants then said invalidated. A fold that throws is a `Rejected` and leaves the log and the store as they
     *  were. Under an action (`emit`), the commit files the calls it reported since its last filing. */
    const amend = (
      nodeId: NodeId,
      reduce: (t: Turn) => { readonly node: Turn; readonly fold: boolean } | undefined,
      emit?: Emit,
    ): Change | undefined => {
      const r = reduce(turnOf(nodeId))
      if (!r) return undefined
      const next = emit ? stageWrite(r.node) : Log.replace(held.log, r.node)
      let invalidated: NodeId[] = []
      if (r.fold)
        try {
          invalidated = refold(next[0], nodeId)
        } catch (cause) {
          const why = cause instanceof Error ? cause.message : String(cause)
          throw new Rejected({ message: `node ${nodeId}: the turns after it do not fold over this change (${why})` })
        }
      const c = change(emit ? commit(emit, next) : held.commit(next))
      return invalidated.length ? { ...c, invalidated } : c
    }
    /** `amend` under an action: the change on its stream, a fold that throws the stream's failure. */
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
    /** A stage's outcome on its node, decided on the node as it stands at the commit (pipeline/outcome.ts): record and
     *  theater run at once and both write `products`, so each reduces the current node, never a copy read before the
     *  other committed. The calls the action reported since its last commit are filed with it. */
    const patch = (emit: Emit, nodeId: NodeId, reduce: (t: Turn) => Turn) =>
      Effect.suspend(() => emit({ kind: "change", ...change(commit(emit, stageWrite(reduce(turnOf(nodeId))))) }))
    const mark = (emit: Emit, nodeId: NodeId, key: StageKey, record: StageRecord) =>
      patch(emit, nodeId, (t) => setStage(t, key, record))
    /** A passage's parent closed, in the synchronous step that lands the passage's node right after it (that commit
     *  files the calls: they are the passage's). */
    const passageDone = (nodeId: NodeId) =>
      held.commit(Log.replace(held.log, setStage(turnOf(nodeId), "passage", { status: "committed" })))
    const saveProducts = (emit: Emit, nodeId: NodeId, got: Turn["products"]) =>
      patch(emit, nodeId, (t) => ({ ...t, products: { ...t.products, ...got } }))
    /** Whether a product id is what a record writes: a product of the card now that is not a theater. */
    const recorded = (id: string) => products().some((p) => p.id === id && p.role !== "theater")
    /** The story's end, decided again on the node with its record as it is now, on a leaf only (a node with turns
     *  after it keeps the end they were played under): `over` when the card's `over` holds there, back to `end` when
     *  it no longer does. A passage that ended the story stays ended (the card's passage said so, not the record);
     *  a stopped or truncated node becomes `over` when the story ended there, as it always did. */
    const closeScene = (node: Turn): Turn => {
      if ((!card.rules.over && !node.beforeOver) || Log.children(held.log, node.id).length) return node
      const settled = derived.at([...chain(node.parent), node])
      if (rpg.over(settled.state, settled.context()))
        return node.end === "over" ? node : { ...node, end: "over", beforeOver: node.end }
      if (node.end !== "over") return node
      const { beforeOver, ...rest } = node
      if (beforeOver) return { ...rest, end: beforeOver }
      return node.passage ? node : { ...rest, end: node.stages?.narrate?.status === "failed" ? "truncated" : "end" }
    }
    /** A stage declined on the node as it stands (`skipStage`, at rest or aimed at the stage running): a stage with no
     *  result is marked skipped; a committed polish gives the narrator's prose back; a committed record takes back its
     *  changes, answers and products, the turns after it folded again. A committed check, theater or passage, and a
     *  stage already skipped, have nothing to decline (undefined). */
    const declined = (t: Turn, stage: PostStageId): { node: Turn; fold: boolean } | undefined => {
      const was = t.stages?.[stage]?.status
      if (was === "skipped") return undefined
      if (was !== "committed") return { node: setStage(t, stage, { status: "skipped" }), fold: false }
      if (stage === "polish") return { node: unpolished(t), fold: false }
      if (stage === "record") return { node: closeScene(unrecordedTo(t, recorded)), fold: true }
      return undefined
    }
    /** How a stage on a node ends there, by `guard`'s verdict: a Stop writes nothing; a skip is the stage declined
     *  (`declined`); a failure is the stage's outcome on a node that holds no result of it, while a node that does (the
     *  stage run again) stays byte for byte as it was and the failure is the stream's (the call is filed under the
     *  node as the action exits); a value is `done`'s to commit. */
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
    /** The passage a settled node opens (the card's first whose `when` holds there): only on a leaf that is not the
     *  story's end, not a passage itself, and not an opening with no line. */
    const passageAt = (nodeId: NodeId): Passage | undefined => {
      const node = turnOf(nodeId)
      if (!card.passages?.length || node.end === "over" || node.passage) return undefined
      if ((node.parent === null && !node.input.text) || Log.children(held.log, nodeId).length) return undefined
      const context = derived.at(chain(nodeId)).context()
      return card.passages.find((p) => holds(p.when, context))
    }

    /** What check and polish read a node's prose against: its line, the state the narrator was given, the guard lines,
     *  the reveals open to it and its brief. A turn decides them before its prose (`Frame`); a stage run again on a
     *  node reads them back from what the node froze (`readingOf`). */
    interface Reading {
      readonly input: Input
      readonly pre: Context
      readonly guard: readonly string[]
      readonly open: readonly (Disclosure & { text: string })[]
      readonly openIds: readonly string[]
      readonly brief: Brief
    }
    /** The guard lines expanded as the names stand now (an unnamed hole as written: what the director and check read,
     *  and check's enum) and the reveals open, with their ids once each (`Literals(openIds)`: a duplicate must never
     *  reach it). The one construction a turn and a stage run again share. */
    const sight = (open: Reading["open"]): Pick<Reading, "guard" | "open" | "openIds"> => ({
      guard: lines(card.guard, layer().names),
      open,
      openIds: [...new Set(open.map((d) => d.id))],
    })
    /** A landed node's reading: its line, brief and open reveals as it froze them, the state its fold gives before
     *  its prose (`sceneContext`, the same the narrator was given). */
    const readingOf = (t: Turn): Reading => ({
      input: t.input,
      pre: sceneContext(chain(t.parent), t).context,
      ...sight(t.opportunities),
      brief: t.brief,
    })
    /** What a turn decided before its prose, kept for the stages after it: check reads the open reveals, the brief and the
     *  guard lines against the same state the narrator was given, and the rewrite narrates again over all of it. */
    interface Frame extends Reading {
      readonly from: "lookup" | "narrate" | "check"
      /** Where the prose streams: under the turn's parent, with its line (a passage's has none). */
      readonly target: DraftTarget
      /** The narrator over this frame (with a check's correction: the pipeline's rewrite). */
      readonly narrate: (target: DraftTarget, correction?: string) => Effect.Effect<Narrated, TurnError>
      /** A node of this frame landed with `reply`, a new version (a rewrite) when `sibling` says so. */
      readonly land: (
        reply: Turn["reply"],
        end: Turn["end"],
        stages: StageMap,
        sibling?: SiblingKind,
      ) => Effect.Effect<NodeId>
    }
    interface Landed {
      readonly id: NodeId
      readonly frame: Frame
    }
    /** What a narration gave: prose that ended, was stopped, or was cut off upstream (`error`), or nothing (stopped before
     *  a character). A failure before any prose fails the narration itself. */
    type Narrated =
      | {
          readonly kind: "prose"
          readonly parts: Turn["reply"]
          readonly end: "end" | "stopped" | "truncated"
          readonly error?: string
        }
      | { readonly kind: "none" }
    const narrated = (stages: StageMap, n: Extract<Narrated, { kind: "prose" }>): StageMap =>
      n.end === "truncated" ? { ...stages, narrate: { status: "failed", ...(n.error && { error: n.error }) } } : stages

    /** `from` is where a sibling starts: lookup (a swipe), narrate (a reword: lookup, beats and brief kept from `base`),
     *  check (an edit: the player's prose stands in for the narrator's, landed at once, check and record run over it). */
    const SIBLING = { lookup: "swipe", narrate: "reword", check: "edit" } as const
    /** One turn up to its node: lookup and direct degrade in place (their failure is a stage outcome on the node, the turn
     *  goes on without them), decide fails the turn, narrate lands the node the moment it has prose. Nothing (undefined)
     *  when the run was stopped before any node. */
    const compose = (
      emit: Emit,
      signal: TurnSignal,
      parent: NodeId | null,
      submitted: Input,
      from: "lookup" | "narrate" | "check",
      base?: Turn,
      start?: readonly (typeof Effect_.Type)[], // a new root's opening (a dynamic greet); a sibling carries its base's
      transition?: Transition,
    ): Effect.Effect<Landed | undefined, TurnError> =>
      Effect.gen(function* () {
        const input = base ? submitted : expandInput(submitted, layer().names)
        // no line and no note: nothing to run the narrator from (an act of nothing, or a sibling of an opening; an edit
        // of the prose alone starts at check and needs none)
        if (from !== "check" && !input.text.trim() && !input.note?.trim())
          return yield* new Rejected({ message: base ? `node ${base.id}: nothing to rerun` : "empty input" })
        const path = chain(parent)
        // nothing a stage left on the line holds a turn back: a failed record or passage is the node's own outcome, and
        // a failed passage is simply passed by once its node has a child
        if (parent !== null && turnOf(parent).end === "over")
          return yield* new Rejected({ message: "terminal node cannot accept children" })
        const seed = transition ?? base?.passageSeed
        const viewPath = seed ? passageView(path, { ...seed, boundary: transition?.boundary ?? base?.boundary }) : path
        const here = derived.at(viewPath)
        // a root's opening settles first, as the fold does (derived.ts `settleFresh`); its events reach this turn's gate
        const opening = start ?? base?.opening
        const { tx, o, fold } = (seed ? derived.at(path) : here).open(
          opening,
          seed && { products: seed.products ?? {}, changes: seed.changes ?? [] },
        )
        const opened = here.context(o.s, tx.world)
        const s0 = o.s
        const resources = here.resources(o.s, tx.world)
        const resident = here.resident()
        const current = fedResources(resources, products()).map((r) => freeze(r))
        const reused = from !== "lookup"
        const invoked = [...new Set(input.invoke ?? [])]
        const selected = resources.filter((r) => invoked.includes(r.resourceId) && r.access.player)
        const invalid = invoked.find(
          (id) => !selected.some((r) => r.resourceId === id) && !(reused && base!.input.invoke?.includes(id)),
        )
        if (invalid !== undefined) return yield* new Rejected({ message: `${invalid}: not invocable` })
        const initial = turnDeliveries(resources, selected)
        let deliveries: DeliverySnapshot[] = reused
          ? [...base!.deliveries]
          : initial.map((r) =>
              freeze(
                r,
                resident.find((s) => s.resourceId === r.resourceId),
              ),
            )
        const looked: Disclosure[] = reused ? [...base!.read] : initial.flatMap((r) => r.disclosures)
        // An edit keeps its original context, but newly selected player tools still need a frozen delivery.
        if (reused) {
          const added = selected.filter((r) => !r.position && !base!.input.invoke?.includes(r.resourceId))
          deliveries.push(
            ...added
              .filter((r) => !deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision))
              .map((r) =>
                freeze(
                  r,
                  [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
                ),
              ),
          )
          looked.push(...added.flatMap((r) => r.disclosures))
        }
        // the pre stages' outcomes: lookup and direct are keyed only when they degraded
        const stages: { -readonly [K in StageKey]?: StageRecord } = {}
        const hasInput = !!(input.text || input.note || input.invoke?.length)
        const lookup = contextLookup(resources, latest([...resident, ...current, ...deliveries]))
        if (!reused && hasInput && lookup.readable().length) {
          // One catalog view per turn (#168), two exclusive readers: a complete one goes to the decision model when there
          // is one, and its answer settles lookup alone; anything else (no decision model, a failed or blocked call, an
          // answer with no probability, an incomplete view) runs the LLM loop with the view in its first request.
          const view = lookup.catalog(input.text || input.note || "")
          const units = view.complete ? view.units : undefined
          const q = units && lookupQuestions({ scene: path.length ? proseOf(path.at(-1)!.reply) : "", input, units })
          const looking = Effect.gen(function* () {
            const settled =
              units && q
                ? yield* decisionPass(emit, "lookup", q.state, q.questions, (answers) => {
                    const s = lookupSelect(answers, units)
                    const r = s.ids && lookup.read(s.ids) // read_context's own delivery: freeze, held, disclosures
                    if (!r || !r.ok) return { lines: s.lines.map(({ label, p }) => ({ label, p })) } // nothing was delivered
                    const delivered = s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []
                    return { lines: s.lines, value: delivered, delivered }
                  })
                : undefined
            if (settled === undefined)
              yield* native(
                emit,
                "lookup",
                ask(opened, input, {
                  stage: "lookup",
                  ledger: here.ledger(),
                  // lookup's own reading: an entry's unread sections listed under it; narrate's `told` stays bare
                  context: latest([...resident, ...deliveries]).map(lookup.told),
                  current: here.known(false, tx.world).current,
                  catalog: catalogBlock(view),
                }),
                {
                  tools: lookup.tools,
                  completion: { text: true },
                  budget: { maxSteps: 5, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
                  call: { name: "lookup" },
                },
              )
          })
          const done = yield* untilStop(signal, Effect.result(looking))
          if (Option.isNone(done)) return undefined
          // lookup degrades: what its tools read before it failed stays delivered, the turn goes on without the rest
          if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)
          deliveries.push(...lookup.delivered)
          looked.push(...lookup.disclosures)
        }
        // decide → settle: one beat at most, the input's one action. decide does not degrade: a turn whose action went
        // unjudged is not narrated (its failure fails the turn, nothing is written, the line goes back to its box)
        const beats: Beat[] = from !== "lookup" ? [...base!.beats] : []
        let end: Turn["end"] = from !== "lookup" && base!.end === "over" ? "over" : "end"
        if (hasInput && card.rules.actions.length && from === "lookup") {
          if (rpg.over(s0, opened)) end = "over"
          else {
            const d = yield* untilStop(
              signal,
              obj(
                emit,
                "decide",
                rpg.decideSchema(s0, opened),
                ask(opened, input, {
                  stage: "decide",
                  ledger: here.ledger(),
                  state: JSON.stringify(s0),
                  menu: rpg.menu(s0, opened),
                }),
              ),
            )
            if (Option.isNone(d)) return undefined
            if (d.value.next !== "end")
              beats.push({ next: d.value.next, chance: (d.value as { chance?: number }).chance, seed: ++seeds })
          }
        }
        const { s: s1, events } = fold(beats)
        const pre = here.context(s1, tx.world)
        // gate: after settlement, on this turn's beat events plus what the turn before emitted after its own gate
        // (derived.ts `gate`). Director only if the card has one and something is open.
        const gateEvents = [...o.events, ...events, ...derived.at(path).post]
        const gate = here.gate({
          state: s1,
          world: tx.world,
          events: [...o.events, ...events],
          before: looked,
        })
        const disclosures = reused ? base!.read : gate.disclosures
        const open = reused ? base!.opportunities : gate.open.map((d) => ({ ...d, text: here.text(d) }))
        const told = (ds: readonly (Disclosure & { text: string })[]): Told[] =>
          ds.map(({ id, text }) => ({ id, text }))
        const seen = sight(open)
        const { guard, openIds } = seen
        let brief: Brief = { must: [], may: openIds }
        if (from !== "lookup") brief = base!.brief
        else if (card.director && open.length) {
          const directed = yield* untilStop(
            signal,
            Effect.result(
              obj(
                emit,
                "direct",
                BriefOf(openIds),
                ask(pre, input, {
                  stage: "direct",
                  ledger: here.ledger(),
                  rules: guard,
                  open: told(open),
                  events: gateEvents,
                }),
              ),
            ),
          )
          if (Option.isNone(directed)) return undefined
          // direct degrades: the default brief (nothing a MUST, everything open a MAY)
          if (directed.value._tag === "Success") brief = directed.value.success
          else stages.direct = failed(directed.value.failure)
        }
        if (!reused) {
          // Freeze gate deliveries before the model runs. Reword/check reuse these exact bytes,
          // even if a card or pack changes after this turn.
          const revealed = [
            ...disclosures,
            ...open.filter((d) => brief.must.includes(d.id) || brief.may.includes(d.id)),
          ]
          for (const id of new Set(revealed.map((d) => d.id))) {
            const e = L().entries.find((e) => e.id === id)!
            const depth = Math.max(...revealed.filter((d) => d.id === id).map((d) => d.layer))
            const r = loreResource(e, depth)
            if (deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision)) continue
            deliveries.push(
              freeze(
                r,
                [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
              ),
            )
          }
          deliveries = uniqueDeliveries(deliveries)
        }
        const fed = here.known(false, pre.world)
        const transcript = seed ? derived.at(path) : here
        const sum = transcript.summary()
        /** narrate, streamed: a stop halts the stream and keeps what it wrote; a `length` finish is asked to go on once
         *  with the partial as a trailing assistant message when the connection declares `prefill`. */
        const narrate = (target: DraftTarget, correction?: string): Effect.Effect<Narrated, TurnError> =>
          Effect.gen(function* () {
            yield* emit({ kind: "stage", phase: "narrate", draft: target })
            // No output cap by default: the model's own limit (128k on Haiku) is the ceiling. A cap is connection config.
            const M = yield* resolveModel("narrate", emit)
            const opts = { name: "narrate", maxOutputTokens: M.maxOutputTokens, effort: M.effort }
            const model = nameOf(M.model)
            /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
             *  (a value here: prose written before it stands). Its call is reported however it ends. */
            const segment = (
              msgs: Message[],
              delivery: ReturnType<typeof narrativeDelivery>,
              req: Pick<DetailedRequest, "wrap">,
              meta: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo },
              priorParts: readonly { type: "text" | "reasoning"; text: string }[] = [],
            ) =>
              Effect.gen(function* () {
                const t0 = Date.now()
                const marked = deliveryMeta(delivery, req)
                let text = ""
                let finished = false
                let reported = false
                const report = (e: Event) => Effect.suspend(() => ((reported = true), emit(e)))
                const landed = (out: unknown, usage: Usage) =>
                  report({
                    kind: "call",
                    phase: "narrate",
                    msgs,
                    out,
                    usage,
                    at: t0,
                    ms: Date.now() - t0,
                    ...(model && { model }),
                    ...(meta.trace && { trace: meta.trace }),
                    ...(meta.wireError && { wireError: meta.wireError }),
                    ...marked,
                  })
                const streaming = Effect.gen(function* () {
                  const invalid = checkDeliver(delivery, M, msgs)
                  if (invalid) return yield* Effect.fail(invalid)
                  const { parts, reply } = yield* streamed(M, msgs, { ...opts, ...delivery })
                  yield* Stream.runForEach(parts, (part) => {
                    if (part.type === "text-delta") text += part.text
                    if (part.type === "finish") finished = true
                    return part.type === "text-delta" || part.type === "reasoning-delta"
                      ? emit({ kind: "delta", part })
                      : Effect.void
                  })
                  return finished ? yield* reply : undefined
                })
                // a Stop cuts the call wherever it is (waiting on the upstream's first byte or mid-stream), at once: the
                // text so far is the reply (undefined: cut)
                const r = yield* Effect.result(
                  Effect.raceFirst(streaming, signal.onStop.pipe(Effect.as(undefined))),
                ).pipe(
                  Effect.onInterrupt(() =>
                    reported
                      ? Effect.void
                      : landed(text ? { text, status: "cancelled" } : { status: "cancelled" }, NO_USAGE),
                  ),
                )
                const failing = (e: ModelError, extra: { out?: unknown; usage?: Usage }) =>
                  report(failedCall("narrate", msgs, model, t0, e, { ...meta, ...marked, ...extra }))
                if (r._tag === "Failure") {
                  yield* failing(r.failure, text ? { out: text } : {})
                  return { parts: text ? [{ type: "text" as const, text }] : [], text, error: r.failure }
                }
                const done = r.success
                if (!done) {
                  // stopped: what it wrote is its output; stopped before a word, the call says cancelled
                  yield* landed(text || { status: "cancelled" }, NO_USAGE)
                  return { parts: [{ type: "text" as const, text }], text, cut: true }
                }
                const extra = { out: done.text || undefined, usage: done.usage }
                if (done.finishReason === "content-filter") {
                  const error = contentFilterError(done, model)
                  yield* failing(error, extra)
                  return { parts: done.parts, text: done.text, error }
                }
                const willResume =
                  priorParts.length === 0 &&
                  done.finishReason === "length" &&
                  M.prefill &&
                  !delivery &&
                  done.text.trim().length > 0
                if (!willResume && !proseOf([...priorParts, ...done.parts]).trim()) {
                  const error = emptyReplyError(done, model)
                  yield* failing(error, extra)
                  return { parts: done.parts, text: done.text, error }
                }
                yield* landed(done.text, done.usage)
                return { parts: done.parts, text: done.text, finishReason: done.finishReason }
              })
            const worn = M.hat === undefined ? undefined : hat?.(M.hat)
            const prep = prepareNarrate({
              card,
              resolvedTrace: layerTrace(),
              hat: worn,
              wire: {
                format: M.format,
                prefill: M.prefill,
                reasoningBack: M.reasoningBack,
                ttl: M.ttl,
              },
              state: pre,
              history: transition?.boundary ? [] : transcript.history(),
              summarized: sum !== undefined,
              told: latest([...resident, ...deliveries]),
              known: transition?.boundary ? fed.known : undefined,
              outcome: events,
              current: fed.current,
              must: open.filter((d) => brief.must.includes(d.id)),
              may: open.filter((d) => brief.may.includes(d.id)),
              tone: brief.tone,
              input,
              correction,
              events: gateEvents,
              packNames: packNames(),
            })
            const delivery = narrativeDelivery(worn, prep)
            const trace = stripTraceRawText(prep.traces)
            const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
            const first = yield* segment(prep.messages, delivery, prep, { trace, wireError: prep.wireError })
            // the salvage (docs/turn-pipeline-sdd-brief.md §2.3.2): prose written stands, nothing written lands nothing
            if (first.error)
              return blank(first.parts)
                ? yield* Effect.fail(first.error)
                : { kind: "prose", parts: first.parts, end: "truncated", error: first.error.message }
            if (first.cut)
              return blank(first.parts) ? { kind: "none" } : { kind: "prose", parts: first.parts, end: "stopped" }
            if (first.finishReason !== "length" || !M.prefill || delivery)
              return { kind: "prose", parts: first.parts, end: "end" }
            yield* emit({ kind: "stage", phase: "narrate" }) // the same draft goes on: no target
            const second = yield* segment(
              [...prep.messages, { role: "assistant", content: first.text }],
              delivery,
              prep,
              {
                trace: [
                  ...trace,
                  {
                    index: prep.messages.length,
                    zone: "tail",
                    subzone: "continuation",
                    role: "assistant",
                    wiredRole: "assistant",
                    contentKind: "text",
                    chars: first.text.length,
                    spans: [],
                  },
                ],
              },
              first.parts,
            ) // resume with the partial as prefix
            const parts = [...first.parts, ...second.parts]
            if (second.error) return { kind: "prose", parts, end: "truncated", error: second.error.message }
            return { kind: "prose", parts, end: second.cut ? "stopped" : "end" }
          })
        const nodeOf = (
          reply: Turn["reply"],
          ended: Turn["end"],
          outcomes: StageMap,
          sibling: SiblingKind | undefined,
        ): Omit<Turn, "id"> => ({
          parent,
          input,
          read: disclosures,
          deliveries,
          opportunities: open,
          beats,
          answers: {},
          brief,
          reply,
          fired: [],
          violated: [],
          ...(opening && { opening }),
          ...(sibling && { sibling }),
          ...(base?.passage && { passage: true as const }),
          ...(base?.boundary && { boundary: true as const }),
          ...transition,
          end: ended === "end" ? (transition?.end ?? end) : ended,
          ...(ended === "end" &&
            end === "over" &&
            !transition?.end &&
            (!base?.passage || base.beforeOver) && { beforeOver: "end" as const }),
          ...(seed && { passageSeed: { products: seed.products ?? {}, changes: seed.changes ?? [] } }),
          changes: [],
          products: seed?.products ?? {},
          ...(Object.keys(outcomes).length ? { stages: outcomes } : {}),
        })
        /** The node lands, with the calls since the last filing; a passage's first node closes its parent's passage in
         *  the same synchronous step (a rewrite of it does not again). */
        const land = (reply: Turn["reply"], ended: Turn["end"], outcomes: StageMap, sibling?: SiblingKind) =>
          Effect.suspend(() => {
            const closed = transition && parent !== null && sibling !== "rewrite" ? passageDone(parent) : undefined
            const added = commit(emit, Log.add(held.log, nodeOf(reply, ended, outcomes, sibling)))
            return (closed ? emit({ kind: "change", ...change(closed) }) : Effect.void).pipe(
              Effect.andThen(emit({ kind: "change", ...change(added) })),
              Effect.as(added.node!.id),
            )
          })
        const target: DraftTarget = { parent, input: transition ? { text: "" } : input }
        const frame: Frame = { from, input, pre, ...seen, brief, target, narrate, land }
        if (from === "check") return { id: yield* land(base!.reply, "end", stages, "edit"), frame }
        const n = yield* narrate(target)
        if (n.kind === "none") return undefined
        return { id: yield* land(n.parts, n.end, narrated(stages, n), base && SIBLING[from]), frame }
      })

    type Verdict = { readonly fired: readonly string[]; readonly violated: readonly string[] }
    /** check, a pure verdict on the node's prose before polish (`rawProse` when polish changed it): the reveals it fired
     *  and the guard rules it broke, committed on the node; when what it fired changed, the turns after the node fold
     *  again before the commit. In a turn, nothing to judge (no guard lines, nothing open) asks nothing and writes
     *  nothing; run again on a node (`again`), it is an empty verdict, committed. Skipped or failed: no verdict. */
    const checkStage = (
      emit: Emit,
      signal: TurnSignal,
      nodeId: NodeId,
      { guard: rules, open, openIds, brief, pre, input }: Reading,
      again = false,
    ): Effect.Effect<"stop" | Verdict | undefined, TurnError> =>
      Effect.gen(function* () {
        const nothing = !rules.length && !open.length
        if (nothing && !again) return undefined
        const t = turnOf(nodeId)
        const text = t.rawProse ?? proseOf(t.reply)
        // The decision model first, when there is one (decision.ts): it settles check only when every answer is clear.
        // Anything else (a middle answer, no probability, a failed or blocked call) runs the LLM check, whose verdict
        // stands whole. Its call is on the trace.
        const judging = Effect.suspend((): Effect.Effect<Verdict, ModelError | NoModel | ConnectionError> => {
          if (nothing) return Effect.succeed({ fired: [], violated: [] })
          const { state, questions } = checkQuestions({
            world: worldBlock(checkBackground(layer(), pre)),
            draft: text,
            rules,
            open,
          })
          const fast = decisionPass(emit, "check", state, questions, (answers) => {
            const v = checkVerdict(answers, rules, openIds, brief.must)
            return {
              lines: [...Object.entries(v.p.rules), ...Object.entries(v.p.open)].map(([label, p]) => ({ label, p })),
              ...(v.pass && { value: { fired: v.fired, violated: [] as readonly string[] } }),
            }
          })
          const llm = obj(
            emit,
            "check",
            Check(openIds, rules),
            ask(pre, input, {
              stage: "check",
              rules,
              open: open.map(({ id, text }) => ({ id, text })),
              must: brief.must,
              prose: text,
            }),
          ).pipe(
            Effect.map((c) => {
              const r = c as { fired?: readonly string[]; violated?: readonly string[] }
              return { fired: r.fired ?? [], violated: r.violated ?? [] }
            }),
          )
          return fast.pipe(Effect.flatMap((c) => (c ? Effect.succeed(c) : llm)))
        })
        let verdict: Verdict | undefined
        const g = yield* guard(signal, nodeId, "check", judging)
        const kind = yield* concluded(emit, nodeId, "check", g, (c) => {
          verdict = c
          const fired = open.filter((d) => c.fired.includes(d.id)).map(({ id, layer }) => ({ id, layer }))
          return amended(emit, nodeId, (cur) => ({
            node: setStage({ ...cur, fired, violated: [...c.violated] }, "check", { status: "committed" }),
            fold: JSON.stringify(cur.fired) !== JSON.stringify(fired),
          }))
        })
        return kind === "stop" ? "stop" : verdict
      })

    /** polish: code scans the prose as the narrator wrote it (`rawProse` when an earlier polish changed it) for the
     *  lexicon as it stands now; hit sentences go to one call keyed by target id, and only the answers that differ from
     *  their sentence are spliced in. The narrator's prose stays as `rawProse` when it changed. In a turn, no hit asks
     *  nothing and writes nothing; run again on a node (`again`), no hit gives the narrator's prose back, committed, with
     *  no call. A failure leaves the prose as it was. */
    const polishStage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, reading: Reading, again = false) =>
      Effect.gen(function* () {
        const t = turnOf(nodeId)
        const text = t.rawProse ?? proseOf(t.reply)
        const targets = scan(text, layer().lexicon)
        const polished = (to: (cur: Turn) => string) =>
          patch(emit, nodeId, (cur) => setStage(polishedTo(cur, to(cur)), "polish", { status: "committed" }))
        if (!targets.length) {
          if (again) yield* polished((cur) => cur.rawProse ?? proseOf(cur.reply))
          return undefined
        }
        const g = yield* guard(
          signal,
          nodeId,
          "polish",
          obj(
            emit,
            "polish",
            Schema.Struct(Object.fromEntries(targets.map((t) => [t.id, Schema.String]))),
            ask(reading.pre, reading.input, {
              stage: "polish",
              hints: targets.flatMap((t) => (t.hints.length ? [`${t.id}: ${t.hints.join("; ")}`] : [])),
              prose: marked(text, targets),
            }),
          ),
        )
        const kind = yield* concluded(emit, nodeId, "polish", g, (out) => polished(() => splice(text, targets, out)))
        return kind === "stop" ? ("stop" as const) : undefined
      })

    const whole = (t: Turn) => t.end === "end" || t.end === "over"
    /** Everything after a node lands: check; when the first draft broke a guard rule or missed a MUST, one rewrite that
     *  lands as its sibling (the first draft stays as the version before it); polish; then the scene settles. A stopped
     *  node ends the run; a truncated one is not judged or polished (its prose is a fragment), only settled. */
    const after = (emit: Emit, signal: TurnSignal, { id, frame }: Landed): Effect.Effect<void, TurnError> =>
      Effect.gen(function* () {
        let at = id
        if (turnOf(at).end === "stopped") return
        if (whole(turnOf(at))) {
          const verdict = yield* checkStage(emit, signal, at, frame)
          if (verdict === "stop") return
          const missed = verdict ? frame.brief.must.filter((m) => !verdict.fired.includes(m)) : []
          // the player's own prose (an edit) is never rewritten: its verdict is recorded and stands
          if (verdict && frame.from !== "check" && (verdict.violated.length || missed.length)) {
            if (yield* signal.isStopped) return
            const correction = [...verdict.violated.map((r) => `rule "${r}"`), ...missed.map((m) => `missed MUST ${m}`)]
            const again = yield* Effect.result(frame.narrate({ ...frame.target, replace: at }, correction.join("; ")))
            if (again._tag === "Failure" || again.success.kind === "none") {
              file(at, emit.take()) // the rewrite's calls are the first draft's, which stands
              // stopped before its first character: the run ends on the first draft; failed before it: it goes on there
              if (again._tag === "Success" || signal.stopped()) return
            } else {
              const n = again.success
              // the rewrite shares the first draft's lookup and brief, so their marks; the first draft's verdict (and
              // anything else decided on it) is the first draft's alone
              const { lookup, direct } = turnOf(id).stages ?? {}
              const shared: StageMap = { ...(lookup && { lookup }), ...(direct && { direct }) }
              at = yield* frame.land(n.parts, n.end, narrated(shared, n), "rewrite")
              if (n.end === "stopped") return
              if (n.end === "end" && (yield* checkStage(emit, signal, at, frame)) === "stop") return
            }
          }
          if (frame.from !== "check" && whole(turnOf(at)) && (yield* polishStage(emit, signal, at, frame)) === "stop")
            return
        }
        yield* settle(emit, signal, at)
      })

    /** Theaters of a node's scene, at once (`list`: the automatic ones of a turn, or those a rerun asks again): each
     *  that answers is kept on the node as it lands. */
    const theaters = (
      emit: Emit,
      nodeId: NodeId,
      list: readonly Product[],
      work: Pick<ReturnType<typeof sceneContext>, "view" | "context">,
      scene: Turn,
      buffer = false,
    ) =>
      Effect.gen(function* () {
        const products: Record<string, unknown> = {}
        let ran = false
        const failedProducts: ProductId[] = []
        let failure: ModelError | NoModel | ConnectionError | undefined
        yield* Effect.forEach(
          list,
          (p) =>
            theater(emit, p, scene, work, "auto").pipe(
              Effect.flatMap((got) => {
                if (!Object.keys(got).length) return Effect.void
                ran = true
                if (!buffer) return saveProducts(emit, nodeId, got)
                Object.assign(products, got)
                return Effect.void
              }),
              Effect.catch((e) =>
                Effect.sync(() => {
                  failedProducts.push(p.id)
                  failure ??= e
                }),
              ),
            ),
          { concurrency: 4, discard: true },
        )
        return { ran, failedProducts, error: failure?.message, failure, products }
      })
    /** The theaters' outcome on the node: the products that failed, or committed. */
    const theaterOutcome = (r: { failedProducts: readonly ProductId[]; error?: string | undefined }): StageRecord =>
      r.failedProducts.length
        ? { status: "failed", ...(r.error && { error: r.error }), failedProducts: [...r.failedProducts] }
        : { status: "committed" }
    /** The theaters run again on a node with no product named: those that failed there, and the automatic ones it
     *  lacks (enabled since, or whose `when` did not hold then). Every one answering commits the stage; a node whose
     *  theaters had committed stays as it was when one fails (what answered is kept), the failure the stream's. */
    const theatersAgain = (emit: Emit, signal: TurnSignal, nodeId: NodeId) =>
      Effect.gen(function* () {
        const t = turnOf(nodeId)
        const was = t.stages?.theater
        const list = products().filter(
          (p) =>
            p.role === "theater" &&
            p.on &&
            p.trigger !== "demand" &&
            (was?.failedProducts?.includes(p.id) || !(p.id in t.products)),
        )
        if (!list.length && was?.status !== "failed")
          return yield* new Rejected({ message: `node ${nodeId}: no theater to run again` })
        const g = yield* guard(
          signal,
          nodeId,
          "theater",
          theaters(emit, nodeId, list, sceneContext(chain(t.parent), t), t, was?.status === "committed"),
        )
        yield* concluded(emit, nodeId, "theater", g, (r) => {
          if (!r.ran && !r.failure) return Effect.void
          if (was?.status !== "committed") return mark(emit, nodeId, "theater", theaterOutcome(r))
          if (r.failure) return Effect.fail(r.failure)
          return saveProducts(emit, nodeId, r.products)
        })
      })
    const EMPTY_RECORD: RecordResult = { changes: [], products: {}, answers: {} }
    /** record ∥ theater on a landed node, then its passage when the settled scene opens one on a leaf (one the player
     *  declined there stays declined). A record that did not commit (failed, skipped, stopped) opens no passage. In a
     *  turn, the automatic theaters run beside the record, and a card with nothing to ask closes the scene on what the
     *  turn did; run again on a node (`again`), the record alone runs, over the node as it stands, and replaces what any
     *  record before it left (nothing to ask: nothing recorded), the turns after it folded again before the commit. */
    const settle = (emit: Emit, signal: TurnSignal, nodeId: NodeId, again = false): Effect.Effect<void, TurnError> =>
      Effect.gen(function* () {
        if (yield* signal.isStopped) return
        const node = turnOf(nodeId)
        let work: ReturnType<typeof recordWork>
        try {
          work = recordWork(chain(node.parent), node)
        } catch (cause) {
          // the card's settlement context cannot be evaluated: the prose stands, the record failed
          const error = new Rejected({ message: cause instanceof Error ? cause.message : String(cause) })
          return void (yield* concluded(emit, nodeId, "record", { kind: "failed", error }, () => Effect.void))
        }
        const asks = work.picks.length > 0 || work.questions !== undefined
        const recording: Effect.Effect<string, TurnError> =
          asks || again
            ? guard(
                signal,
                nodeId,
                "record",
                asks
                  ? record(emit, work.picks, work.context, work.view, work.pre, node, work.questions)
                  : Effect.succeed(EMPTY_RECORD),
              ).pipe(
                Effect.flatMap((g) =>
                  concluded(emit, nodeId, "record", g, (rec) =>
                    amended(emit, nodeId, (cur) => ({ node: closeScene(recordedTo(cur, rec, recorded)), fold: true })),
                  ),
                ),
              )
            : Effect.suspend(() => {
                // nothing to ask: the scene closes on what the turn did
                const cur = turnOf(nodeId)
                const closed = closeScene(cur)
                return (closed === cur ? Effect.void : patch(emit, nodeId, () => closed)).pipe(Effect.as("done"))
              })
        const playing =
          !again && work.theaters.length
            ? guard(signal, nodeId, "theater", theaters(emit, nodeId, work.theaters, work, node)).pipe(
                Effect.flatMap((g) =>
                  g.kind === "done" && !g.value.ran && !g.value.failedProducts.length
                    ? Effect.void
                    : concluded(emit, nodeId, "theater", g, (r) => mark(emit, nodeId, "theater", theaterOutcome(r))),
                ),
              )
            : Effect.void
        const [rec] = yield* Effect.all([recording, playing], { concurrency: 2 })
        if (rec !== "done" || (yield* signal.isStopped)) return
        if (turnOf(nodeId).stages?.passage?.status === "skipped") return
        const p = passageAt(nodeId)
        if (p) yield* passage(emit, signal, nodeId, p)
      })

    /** A greeting node: the card's opening as a root, with no player input; its `do` is the node's opening. Under an
     *  action (a passage's), `emit` files the action's calls under it. */
    const greet = (g: Greeting, parent: NodeId | null = null, transition?: Transition, emit?: Emit): Change => {
      const next = Log.add(held.log, {
        parent,
        input: { text: "" },
        read: [],
        deliveries: [],
        opportunities: [],
        ...(g.do ? { opening: g.do } : {}),
        beats: [],
        answers: {},
        end: "end",
        brief: { must: [], may: [] },
        reply: [{ type: "text", text: named(g.text ?? "") }], // the transcript holds the names as they stand now
        fired: [],
        violated: [],
        products: {},
        changes: [],
        ...transition,
        ...(transition && {
          passageSeed: { products: transition.products ?? {}, changes: transition.changes ?? [] },
          changes: [],
        }),
      })
      derived.at(chain(parent)).settle(next[1].node!)
      return change(emit ? commit(emit, next) : held.commit(next))
    }

    /** A passage on a settled leaf: the interval's digest (a record over the line, with any theater it names), then its
     *  node: narrated from the passage's note through the whole pipeline, or its text as written. The parent's passage
     *  is done the moment that node lands; a stop or a skip before it leaves no node. */
    const passage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, p: Passage): Effect.Effect<void, TurnError> =>
      Effect.gen(function* () {
        // what the node's own stages left unfiled (a theater that failed after its last commit) is the node's, not the
        // passage's that lands next
        file(nodeId, emit.take())
        const path = chain(nodeId)
        const here = derived.at(path)
        const digesting = Effect.gen(function* () {
          const asked = products().filter((q) => p.digest?.includes(q.id))
          // An explicit interval digest can name a theater too. Keep its transcript view
          // and store its independent output alongside the digest on the passage node.
          const digestScene = { input: { text: "" }, reply: [], deliveries: [] }
          const digest = yield* record(
            emit,
            withCatalogs(
              asked.filter((q) => q.role !== "theater"),
              catalogs(),
              here.context(),
            ),
            here.context(),
            path,
            here.state,
            digestScene,
            undefined,
            true,
          )
          const extras = yield* Effect.forEach(
            asked.filter((q) => q.role === "theater"),
            (q) =>
              theater(emit, q, digestScene, { view: path, context: here.context() }, "interval").pipe(
                Effect.catchTag("tavern/ModelError", () => Effect.succeed({})),
              ),
            { concurrency: 4 },
          )
          return {
            passage: true as const,
            ...(p.digest !== undefined && { boundary: true as const }),
            ...(p.end && { end: "over" as const }),
            products: Object.assign({}, digest.products, ...extras),
            changes: digest.changes,
          } satisfies Transition
        })
        const d = yield* guard(signal, nodeId, "passage", digesting)
        if (d.kind !== "done") return void (yield* concluded(emit, nodeId, "passage", d, () => Effect.void))
        const transition = d.value
        if (!p.note?.trim()) {
          const closed = passageDone(nodeId)
          const child = greet(p, nodeId, transition, emit)
          yield* emit({ kind: "change", ...change(closed) })
          return yield* emit({ kind: "change", ...child })
        }
        // its narration is cut by a skip of the passage; a stop it handles itself (narrate lands what it wrote)
        const c = yield* skippable(
          signal,
          nodeId,
          "passage",
          compose(emit, signal, nodeId, { text: "", note: p.note }, "lookup", undefined, p.do, transition),
        )
        if (c.kind !== "done") return void (yield* concluded(emit, nodeId, "passage", c, () => Effect.void))
        if (c.value) yield* after(emit, signal, c.value)
      })

    /** A whole turn: its node, then everything after it. */
    const turn = (
      emit: Emit,
      signal: TurnSignal,
      parent: NodeId | null,
      submitted: Input,
      from: "lookup" | "narrate" | "check",
      base?: Turn,
      start?: readonly (typeof Effect_.Type)[],
    ): Effect.Effect<void, TurnError> =>
      compose(emit, signal, parent, submitted, from, base, start).pipe(
        Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
      )
    const sibling = (
      nodeId: NodeId,
      from: "lookup" | "narrate" | "check",
      signal: TurnSignal,
      patch?: Partial<Turn>,
    ) => {
      const original = turnOf(nodeId)
      const base = { ...original, ...patch, input: original.input }
      return emitting((emit) => turn(emit, signal, base.parent, patch?.input ?? base.input, from, base), rest(), signal)
    }
    const moveHead = (next: Parameters<typeof held.commit>[0]) => {
      const old = held.log.head
      const result = change(held.commit(next))
      if (old === result.head || !views.some((v) => residency(v) === "latest")) return result
      const affected = [old, result.head].filter((id): id is NodeId => id !== null && held.log.nodes.has(id))
      return { ...result, invalidated: affected }
    }

    const expandedWorld = (state: ReturnType<ReturnType<typeof derived.at>["context"]>) =>
      Object.fromEntries(
        products()
          .filter((p) => p.role === "world")
          .map((p) => [p.id, worldValue(p, state.world[p.id])]),
      )

    const toTimeline = (parents: readonly Turn[], n: Node): TimelineNode => {
      let state: ReturnType<ReturnType<typeof derived.at>["context"]> | undefined
      let world: Record<string, unknown> | undefined
      const context = () => (state ??= derived.at([...parents, n.turn]).context())
      const matches = nodeCondition(n.state, n.events, context)
      const media = projectNodeMedia({
        views,
        media: card.media,
        products: products(),
        catalogs: catalogs(),
        turnProducts: n.turn.products,
        fields: n.state,
        events: n.events,
        context,
      })
      const titles = A.packTitles
      const node = timelineNode(n, derived.at(parents).state, card.rules, products(), media, (id) =>
        Object.hasOwn(titles, id) ? titles[id] : undefined,
      )
      const applicable = views.filter((v) => !v.when || matches(v.when))
      const turnFields = views.some((v) => residency(v) === "turn")
      if (turnFields) node.fields = n.state
      const latestContext = {
        ...(card.rules.derived?.length && { derived: context().derived! }),
        fields: n.state,
        get world() {
          return (world ??= expandedWorld(context()))
        },
      }

      // Evaluate each shell as it could appear on its turn. Only displayed images travel with history.
      const gallery = card.media?.gallery
      const viewImages = gallery?.length
        ? applicable.flatMap((view) => {
            // as on its own turn, where a `latest` view is on the head: only a turn view with nothing to show is out
            if (viewMount(view, { applies: true, head: true, theater: node.theater }) === "turn-nothing") return []
            const bindings = viewBindings({
              view,
              node,
              products: products(),
              names: layer().names,
              fields: card.rules.fields,
              ...(residency(view) === "latest" && { context: latestContext }),
            })
            return displayedImages(view.tree, bindings).filter((hit) => gallery.includes(hit.catalog))
          })
        : []
      const head = n.id === held.log.head
      // drawn here or on its own turn: everything that applies but a `latest` view off the head
      const rendered = applicable.filter(
        (v) => viewMount(v, { applies: true, head, theater: node.theater }) !== "latest-not-head",
      )
      if (rendered.some((v) => residency(v) === "latest")) node.latestContext = { ...latestContext }
      // a `latest` view applies on history too, though it mounts only on the head: its claim on `consumes` holds there
      if (views.some((v) => v.when)) node.applicableViews = applicable.filter((v) => v.when).map((v) => v.id)
      if (!head && media?.viewMedia) {
        const slots = media.viewMedia.filter((slot) => rendered.some((v) => v.id === slot.viewId))
        if (slots.length) media.viewMedia = slots
        else delete media.viewMedia
      }
      if (viewImages.length) (node.media ??= {}).viewImages = viewImages
      return node
    }

    return {
      card,
      rpg,
      derived,
      layer,
      products,
      catalogs,
      named,
      project,
      change,
      sceneContext,
      theater,
      patch,
      amended,
      theaterOutcome,
      turn,
      readingOf,
      checkStage,
      polishStage,
      theatersAgain,
      settle,
      declined,
      amend,
      passage,
      passageAt,
      sibling,
      greet,
      moveHead,
      expandedWorld,
      toTimeline,
    }
  }
  /** The request's assembly: the card's latest version under the player's rows as they stand now. */
  const assembly = () => assemble(getPrepared(), rows())
  const now = () => scope(assembly())

  return {
    greet: (...args: Parameters<ReturnType<typeof scope>["greet"]>) => now().greet(...args),
    /** The greet action: greeting `greeting` (0 by default; none on a card without greetings, when a note is given), with
     *  the player's `opening` (effects on `start` fields only) after its `do` and the player's `note` after its own.
     *  A greeting with text and no note is the static root above; otherwise node 0 is narrated from the note on the
     *  opened state, its text never prepended. */
    begin: (
      a: { greeting?: number; opening?: readonly (typeof Effect_.Type)[]; note?: string },
      signal: TurnSignal = unsignalled(),
    ): Events => {
      const S = now()
      const { card } = S
      const i = a.greeting ?? 0
      const g = card.greetings[i] ?? (!card.greetings.length && a.note ? {} : undefined)
      if (!g) return Stream.fail(new Rejected({ message: `no greeting ${i}` }))
      for (const e of a.opening ?? []) {
        const f = "path" in e ? card.rules.fields.find((f) => f.path === e.path) : undefined
        if (!f?.start || f.hidden)
          return Stream.fail(
            new Rejected({
              message: `${"path" in e ? e.path : JSON.stringify(e)}: not a field the player sets at the start`,
            }),
          )
      }
      const opening = [...(g.do ?? []), ...(a.opening ?? [])]
      // text and note count when they say something (lint `empty-greeting` reads them the same way)
      const note = [g.note?.trim() && g.note, a.note?.trim() && a.note].filter(Boolean).join("\n\n")
      if (g.text?.trim() && !note)
        return Stream.succeed<Event>({ kind: "change", ...S.greet({ ...g, ...(opening.length && { do: opening }) }) })
      return emitting(
        (emit) =>
          S.turn(emit, signal, null, { text: "", note }, "lookup", undefined, opening.length ? opening : undefined),
        rest(),
        signal,
      )
    },
    /** One stage of a node run now (`StageAction`), on any node, whatever that stage left there and whatever follows the
     *  node: check (a verdict alone, never a rewrite), polish (from the narrator's prose, against the lexicon now),
     *  record (in place of any record before it, the turns after it folded again before the commit; a leaf's end
     *  decided again and its passage opened), theater (one product asked for, or those that failed and the automatic
     *  ones the node lacks), passage (on a leaf only). A stage that fails on a node holding no result of it is an
     *  outcome on the node; on one that does, the node stays as it was and the failure is the stream's. A Stop writes
     *  nothing; either way the calls are filed under the node. */
    runStage: (a: Extract<StageAction, { kind: "runStage" }>, signal: TurnSignal = unsignalled()): Events => {
      const S = now()
      const t = turnOf(a.node)
      const refuse = (message: string) => Stream.fail(new Rejected({ message }))
      const run = (body: (emit: Emit) => Effect.Effect<unknown, TurnError>) => emitting(body, rest(a.node), signal)
      switch (a.stage) {
        case "check":
        case "polish": {
          let reading: ReturnType<typeof S.readingOf>
          try {
            reading = S.readingOf(t)
          } catch (cause) {
            return refuse(
              `node ${a.node}: its scene cannot be read (${cause instanceof Error ? cause.message : String(cause)})`,
            )
          }
          return run((emit) =>
            a.stage === "check"
              ? S.checkStage(emit, signal, a.node, reading, true)
              : S.polishStage(emit, signal, a.node, reading, true),
          )
        }
        case "record":
          return run((emit) => S.settle(emit, signal, a.node, true))
        case "passage": {
          if (Log.children(held.log, a.node).length) return refuse("passage requires a leaf node")
          const p = S.passageAt(a.node)
          if (!p) return refuse(`node ${a.node}: no passage opens here`)
          return run((emit) => S.passage(emit, signal, a.node, p))
        }
        case "theater": {
          if (a.product === undefined) return run((emit) => S.theatersAgain(emit, signal, a.node))
          const p = S.products().find((x) => x.id === a.product)
          if (!p) return refuse(`${a.product}: not a product of this card`)
          if (p.role !== "theater") return refuse(`${a.product}: not a theater product`)
          return run((emit) =>
            Effect.gen(function* () {
              const work = S.sceneContext(chain(t.parent), t)
              const g = yield* guard(signal, a.node, "theater", S.theater(emit, p, t, work, "demand"))
              if (g.kind === "failed") return yield* Effect.fail(g.error)
              if (g.kind === "skip") return yield* S.amended(emit, a.node, (cur) => S.declined(cur, "theater"))
              if (g.kind !== "done") return
              yield* S.patch(emit, a.node, (cur) => {
                const next = { ...cur, products: { ...cur.products, ...g.value } }
                const was = cur.stages?.theater
                if (!was?.failedProducts?.includes(p.id) || !(p.id in g.value)) return next
                const left = was.failedProducts.filter((id) => id !== p.id)
                return setStage(next, "theater", S.theaterOutcome({ failedProducts: left, error: was.error }))
              })
            }),
          )
        }
      }
    },
    /** A stage declined on a node at rest (`skipStage`): a stage with no result is marked skipped; a committed polish
     *  gives the narrator's prose back; a committed record is taken back, the turns after it folded again before the
     *  commit; a passage only on a leaf that has one to decline. A running stage is skipped through the run's signal
     *  instead (server turn.ts), and the run writes the same. */
    skipStage: (nodeId: NodeId, stage: PostStageId): Change => {
      const t = turnOf(nodeId)
      const S = now()
      if (stage === "passage") {
        if (Log.children(held.log, nodeId).length) throw new Rejected({ message: "passage requires a leaf node" })
        if (t.stages?.passage?.status !== "failed" && !S.passageAt(nodeId))
          throw new Rejected({ message: `node ${nodeId}: no passage to skip` })
      }
      const c = S.amend(nodeId, (cur) => S.declined(cur, stage))
      if (!c) throw new Rejected({ message: `node ${nodeId}: no ${stage} to decline` })
      return c
    },
    context: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).context(),
    /** The entries a turn under `nodeId` could look up, as catalog lines: unlocked, model-readable, not in the request
     *  (context.ts `units`; the instrument bin/decision-lookup.ts asks them). */
    readable: (nodeId: NodeId | null) => now().derived.at(chain(nodeId)).lookup().units(),
    activeContext: (nodeId: NodeId | null): ActiveContextView => {
      if (nodeId !== null && !held.log.nodes.has(nodeId)) throw new Rejected({ message: "no node " + nodeId })
      const S = now()
      const here = S.derived.at(chain(nodeId))
      const state = here.context()
      return {
        worldState: state,
        playerCatalog: here.playerCatalog(),
        products: S.expandedWorld(state),
      }
    },
    projectTimeline: (n: Node): TimelineNode => now().toTimeline(chain(n.parent), n),
    timelineNode: (id: NodeId): TimelineNode => {
      const S = now()
      const path = chain(id)
      return S.toTimeline(path.slice(0, -1), S.derived.at(path).node(false))
    },
    timeline: (): Log.Snapshot<TimelineNode> => {
      const S = now()
      return {
        nodes: [...held.log.nodes.values()].map((t) => {
          const path = chain(t.id)
          return S.toTimeline(path.slice(0, -1), S.derived.at(path).node(false))
        }),
        head: held.log.head,
        next: held.log.next,
      }
    },
    detail: (id: NodeId) => {
      const S = now()
      const t = turnOf(id)
      return turnDetail(S.derived.at(chain(id)).node(false), S.derived.at(chain(t.parent)).state, S.card.rules)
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
    /** Head moves to a version's newest leaf (its whole follow-up comes back), or to null: an empty line. */
    checkout: (id: NodeId | null): Change => now().moveHead(Log.checkout(held.log, id)),
    /** The card's openings, for the greet action: a new thread is a new root, so the client asks for one by index. */
    get greetings() {
      return getPrepared().card.greetings
    },
    /** A node and its descendants gone for good: deleting a thread is dropping its root. */
    drop: (id: NodeId): Change => now().moveHead(Log.drop(held.log, id)),
    /** The card's rules as data, for a client that draws state: field bounds and options, action ids. */
    get rules() {
      return getPrepared().card.rules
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
    /** The player's turn: a child of `parent` (null for a root), every stage the card declares. */
    act: (parent: NodeId | null, input: Input, signal: TurnSignal = unsignalled()): Events => {
      const S = now()
      return emitting((emit) => S.turn(emit, signal, parent, input, "lookup"), rest(), signal)
    },
    // Siblings: the same input under the same parent, started at a later stage. Nothing of the original is reused
    // except what the stage order already fixed before the start point.
    swipe: (nodeId: NodeId, signal: TurnSignal = unsignalled()): Events => now().sibling(nodeId, "lookup", signal),
    /** A rewrite may carry a word to the narrator ("plainer"): it joins the input's note, this sibling's only. */
    reword: (nodeId: NodeId, note?: string, signal: TurnSignal = unsignalled()): Events => {
      const i = turnOf(nodeId).input
      const S = now()
      const joined = [i.note, note && S.named(note)].filter(Boolean).join("\n")
      return S.sibling(nodeId, "narrate", signal, joined ? { input: { ...i, note: joined } } : undefined)
    },
    /** The player rewrites the prose, or their own line under it, or both: a sibling carrying the new text, landed at
     *  once (whatever the models do after, the player's prose is saved), with check and record run over it, so what
     *  enters the record is only what the edit fired and answered (README §5 direction 3). Revising the line while
     *  keeping the prose is for a change of wording, not of what happened: the beats stay. A new version keeps none of
     *  the old one's stage outcomes and no `rawProse`. */
    edit: (nodeId: NodeId, patch: { text?: string; input?: Input }, signal: TurnSignal = unsignalled()): Events => {
      if (patch.text === undefined && !patch.input)
        return Stream.fail(new Rejected({ message: `node ${nodeId}: nothing to edit` }))
      const S = now()
      const { id: _, stages: __, rawProse: ___, stageRevision: _rev, ...t } = turnOf(nodeId)
      // an opening (no line, no note): there is nothing for check or record to read the prose against, so the sibling
      // root is the greeting with the player's prose in its place, its effects kept, and no call is made
      if (!patch.input && !t.input.text && !t.input.note && !t.input.invoke?.length)
        return emitting(
          (emit) =>
            emit({
              kind: "change",
              ...S.change(
                commit(
                  emit,
                  Log.add(held.log, { ...t, reply: [{ type: "text", text: patch.text! }], sibling: "edit" }),
                ),
              ),
            }),
          rest(),
        )
      return S.sibling(nodeId, "check", signal, {
        ...(patch.text !== undefined && { reply: [{ type: "text", text: patch.text }] }),
        ...(patch.input && { input: expandInput(patch.input, S.layer().names) }),
      })
    },
    /** The player sets fields on a node (a status bar's +/-): effects appended to the node's `adjust`, validated against
     *  the card's bounds and enums now, replayed in the fold after everything the turn itself did. Every descendant sees
     *  it. A value outside the field throws and leaves the node as it was. */
    setField: (nodeId: NodeId, effects: readonly (typeof Effect_.Type)[]): Change => {
      const S = now()
      const t = turnOf(nodeId)
      if (effects.some((e) => "event" in e)) throw new Rejected({ message: "setField cannot emit events" })
      const current = S.derived.at(chain(nodeId)).context()
      const world = worldEffects(S.products(), S.catalogs(), current.world, true)
      try {
        S.rpg.apply(current.fields, effects, world.write)
      } catch (cause) {
        if (Schema.isSchemaError(cause)) throw new Rejected({ message: cause.message })
        throw cause
      }
      const adjust = [...(t.adjust ?? []), ...effects]
      return { invalidated: [], ...S.amend(nodeId, (cur) => ({ node: { ...cur, adjust }, fold: true }))! }
    },
  }
}
export type Session = ReturnType<typeof makeSession>

// ───────── The action vocabulary as data: what a client sends, decoded at the trust boundary ─────────

const InputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  invoke: Schema.optionalKey(Schema.Array(ResourceId)),
})
/** One stage of a node (docs/turn-pipeline-sdd-brief.md §2.5.1): run it (`runStage`; a theater names the product it
 *  asks for) or decline it (`skipStage`). A product is representable on the theater member alone. */
export const StageAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literals([...PatchStageId.literals, "passage"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literal("theater"),
    product: Schema.optionalKey(ProductId),
  }),
  Schema.Struct({ kind: Schema.Literal("skipStage"), node: NodeId, stage: PostStageId }),
])
export type StageAction = typeof StageAction.Type
export const Action = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("act"),
    parent: Schema.optionalKey(Schema.NullOr(NodeId)), // absent: under head; null: a root
    input: InputSchema,
  }),
  // a new root from the card's opening, with the player's start effects and note (Session.begin)
  Schema.Struct({
    kind: Schema.Literal("greet"),
    greeting: Schema.optionalKey(Schema.Int),
    opening: Schema.optionalKey(Schema.Array(Effect_)),
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("checkout"), node: Schema.NullOr(NodeId) }), // head to a version's newest leaf, or an empty line
  Schema.Struct({ kind: Schema.Literal("swipe"), node: NodeId }),
  Schema.Struct({ kind: Schema.Literal("reword"), node: NodeId, note: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("edit"),
    node: NodeId,
    text: Schema.optionalKey(Schema.String), // the prose rewritten
    input: Schema.optionalKey(InputSchema), // the player's line revised, the prose kept
  }),
  Schema.Struct({ kind: Schema.Literal("setField"), node: NodeId, effects: Schema.Array(Effect_) }),
  ...StageAction.members,
])
export type Action = typeof Action.Type
export const decodeAction = Schema.decodeUnknownSync(Action)
/** One action, one stream, whatever its kind: the synchronous ones become a single `change` event. `signal`: the
 *  player's Stop and a running stage's skip (pipeline/signal.ts); none, nothing stops the run. */
export const perform = (s: Session, a: Action, signal: TurnSignal = unsignalled()): Events =>
  Stream.suspend(() => {
    const node = "node" in a ? a.node : a.kind === "act" ? a.parent : undefined
    if (node != null && !s.log.nodes.has(node)) return Stream.fail(new Rejected({ message: "no node " + node }))
    try {
      switch (a.kind) {
        case "act":
          return s.act(a.parent === undefined ? s.log.head : a.parent, a.input, signal)
        case "greet":
          return s.begin(a, signal)
        case "checkout":
          return Stream.succeed<Event>({ kind: "change", ...s.checkout(a.node) })
        case "swipe":
          return s.swipe(a.node, signal)
        case "reword":
          return s.reword(a.node, a.note, signal)
        case "edit":
          return s.edit(a.node, a, signal)
        case "setField":
          return Stream.succeed<Event>({ kind: "change", ...s.setField(a.node, a.effects) })
        case "runStage":
          return s.runStage(a, signal)
        case "skipStage":
          return Stream.succeed<Event>({ kind: "change", ...s.skipStage(a.node, a.stage) })
      }
    } catch (cause) {
      if (cause instanceof Rejected) return Stream.fail(cause)
      throw cause
    }
  })
