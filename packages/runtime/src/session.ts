import { HatId, ModelId, NodeId, ProductId, ProviderId, ResourceId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { activeLore, loreLayers } from "./card.ts"
// A session: one card, the player's rows (layer.ts), one connection, one log tree. Its interface is the crossing protocol the
// client speaks: player actions in (each returns the stream of events it causes, ending with the node), node
// projections out. The in-process callers (test/loop.test.ts, test/live.ts) and the wire adapter cross the same seam.
//
// One turn, wiring §9/§10 (beats), §13 (brief, guardrail), §14 (layered lore), §17 (record, views), §18 (head).
// Order: lookup → decide/settle (one beat at most) → gate → direct → narrate → check → polish → record. The gate runs AFTER settlement
// because a window can depend on what this turn produced (the sword cut exposes the tattoo). Polish (src/polish.ts) is
// a call only when code found lexicon hits in the final prose; it rewrites those sentences alone, and its output is not
// checked again (#63): a deliberate saving of one call, taken because the rewrite is confined to the hit sentences
// outside dialogue, the question asks for the same sentence said plainly, and a blank answer keeps the sentence
// (polish.ts `splice`). The verdict on the node is check's, on the prose before polish; a rewrite that drops a clue's
// wording or brushes a guard rule is the price.
// record uses an attempt-local transaction; lookup uses native read-only tools and revisioned context snapshots.
// Truncation: a narrate that finishes with "length" is re-asked once with the partial as a trailing assistant message
// when the connection declares `prefill`; the turn records the concatenation once. Current Claude rejects the prefix
// (docs/provider-reading.md §7), so on such connections the partial stands and recovery is still undecided.
// Compression (§17.3/§18.4): before each narrate, fold the leading turns in blocks; the summary is a cached code fold,
// nodes are untouched, and lore dedupe keeps working because deliveries live on the nodes, not in the view.
// Player actions on a node, each with its landing in the log tree (docs/card-reading-2.md §8 item 8): `swipe` and
// `reword` (a sibling, from lookup / from narrate), `edit` (a sibling carrying the player's prose, check and record
// rerun), `setField` (effects on the node, folded last), `demand` (a product on the node). An option is not an action
// either: the client fills the box with it and the player sends it as an act. Entry invocations ride on that input.
// "Continue" is not a kind: with no output cap the model ends where
// it ends, and "go on" is an note turn. Stop has two meanings by stage: before the prose starts, the action is
// interrupted and leaves nothing; once it streams, `stop` halts the prose where it is, check is skipped (the player cut
// the draft, not the model), record runs, and the node is saved with `end: "stopped"`, so "go on" has a node to follow.
// Cache (docs/provider-reading.md §6 item 3): three breakpoints, where the request stops being byte-stable across turns:
// the end of the head (the connection's TTL: 1h for a person), the folded summary, and the last history message
// before this turn's input. The transcript is append-only, so everything before the input is a cached read next turn;
// no padding for the model's minimum prefix, which a head plus one turn crosses on its own.
// Events: `stage` when a stage begins, `delta` for each narrate part as it streams, `call` when a call returns (the
// request, the answer, the cost: what the inspector shows), `node` when a node is saved or amended.
// Errors: on the stream, a model failure is a `ModelError` and an action the story's state refuses now (empty input, a
// terminal or unsettled parent, a settlement or passage already running or overtaken, an id not invocable here) is a
// `Rejected`. An action the session refuses before any stream starts (an unknown product, a field outside its range) is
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
import { Deferred, Effect, Queue, Schema, Stream } from "effect"
import { tokens } from "./tokens.ts"
import { Effect_, makeCard, shownGreeting, type Beat, type Card, type Greeting, type State } from "./card.ts"
import { holds, expandState, type State as Paths } from "./cond.ts"
import { gateOf, makeDerived, type Node } from "./derived.ts"
import { staged, type Hat } from "./fragment.ts"
import { policyFor, type Policy } from "./history.ts"
import { textOf as proseOf, type Brief, type Input, type Turn as TurnOf } from "./journal.ts"
import * as Log from "./log.ts"
import {
  catalogsOf,
  resolve,
  resolveWithTrace,
  shown,
  checkBackground,
  type Resolved,
  type ResolvedTrace,
  type Rows,
} from "./layer.ts"
import { makeLore, namedLore, type Disclosure, type Lore } from "./lore.ts"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { canonicalJson } from "./canonical-json.ts"
import { compileCardViews } from "./view-template.ts"
import { residency, viewMount } from "./view-shell.ts"
import { displayedImages, viewBindings } from "./view-bindings.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import { lines, expand, expandInput } from "./names.ts"
import { marked, scan, splice } from "./polish.ts"
import { prepareHat, prepareNarrate, stripTraceRawText } from "./preview.ts"
import { request, worldBlock, type Ask, type DetailedRequest, type Told } from "./request.ts"
import type { MessageTrace, WireErrorInfo, WrapTrace } from "./trace.ts"
import { checkQuestions, checkVerdict, lookupQuestions, lookupSelect, type Line } from "./decision.ts"
import { cap, shapeSchema, withCatalogs, askedAt, productAsks, type Catalog, type Product } from "./product.ts"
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
export type Event =
  | { kind: "exchange"; phase: Phase; attempt: number; model: string; exchange: Exchange }
  | { kind: "stage"; phase: Phase }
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
/** A product as a call asked for it: what its answer is called, how it is drawn, and whose it is (layer.ts `From`). */
export type Asked = Pick<Product, "id" | "label" | "shape" | "role" | "surface"> & { from: string }
export type TheaterMode = "auto" | "demand" | "interval"
/** An action the story's state refuses now; the message is the reason, shown as the turn's error. */
export { Rejected } from "./rejected.ts"
/** What an action's stream can fail with. */
export type TurnError = ModelError | Rejected | ConnectionError | NoModel
export type Events = Stream.Stream<Event, TurnError>
export type Change = Log.Change<Node> & { invalidated?: readonly NodeId[] }
/** A stop signal: completes when the player halts the prose (a Deferred's await on the wire). Only narrate listens. */
export type Stop = Effect.Effect<void>
type Emit = ((e: Event) => Effect.Effect<void>) & { observe: (phase: Phase) => OnExchange }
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
 *  swallowing it would leave the stream open forever. */
const emitting = (body: (emit: Emit) => Effect.Effect<unknown, TurnError>): Events =>
  Stream.callback<Event, TurnError>((q) => {
    let serial = 0
    const observe = (phase: Phase): OnExchange => {
      let attempt = 0
      return (exchange, model) => {
        if (exchange.kind === "request") attempt = ++serial
        Queue.offerUnsafe(q, { kind: "exchange", phase, attempt, model, exchange })
      }
    }
    const emit = Object.assign((e: Event) => Effect.asVoid(Queue.offer(q, e)), { observe })
    return Effect.exit(body(emit)).pipe(
      Effect.andThen((x) => (x._tag === "Success" ? Queue.end(q) : Queue.failCause(q, x.cause))),
    )
  })

/** What a card is, read off its structure (design/new-story-and-tags.md §5.1): the harness's closed vocabulary (the
 *  player's own filing words are `Local.tags`, #133). `mode` is the default channel; each flag is whether the card has that mechanism (a
 *  visible field, an action, a readout, a lore entry, more than one opening); `tokens` is what the card's own text
 *  costs each turn, estimated (tokens.ts): the persona, fixed entries and fiction, as if all held. The keys are
 *  identifiers; a client draws them in its own words. Feeds both GET /cards rows and `cardView`. */
export const facets = (card: Card, personaLines = [card.persona?.name, card.persona?.text].filter(Boolean)) => ({
  hasPlayerCharacter: card.hasPlayerCharacter !== false,
  fields: card.rules.fields.some((f) => !f.hidden),
  actions: card.rules.actions.length > 0,
  readouts: !!card.rules.readouts?.length,
  lore: card.lore.length > 0,
  openings: card.greetings.length > 1,
  tokens: tokens(
    [
      ...personaLines,
      ...card.fiction.map((f) => f.text ?? ""),
      ...activeLore(card)
        .filter((e) => e.position)
        .flatMap((e) => e.layers),
    ].join("\n"),
  ),
})
export type Facets = ReturnType<typeof facets>

/** What a client draws a card by (server GET /card, GET /cards/<id>): read off the Card and the player's rows alone, so
 *  the card page opens before any story of the card exists. Not the card: fragment bodies, guard lines and lore stay on
 *  the server (a ban is a prompt, to a player too). `layer` is the one merge (layer.ts), including visible product wording:
 *  a client merges nothing. */
export const cardView = (card: Card, rows: Rows = {}) => {
  const resolved = resolve(card, rows)
  const f = facets(card) // once: the shelf row's facets and the head size are the same reading
  const catalogs = catalogsOf(card, rows)
  return {
    meta: {
      id: card.id,
      title: card.title ?? card.id,
      summary: card.summary,
      creator: card.creator, // the author's three facts about the card, for the card page
      version: card.version,
      source: card.source,
      heading: card.heading,
      hasPlayerCharacter: f.hasPlayerCharacter,
      director: !!card.director,
      guard: card.guard.length,
      lore: { entries: card.lore.length, layers: card.lore.reduce((n, e) => n + loreLayers(e).length, 0) }, // the card's size; what is readable now is on the node
      tokens: { head: f.tokens }, // what the card's own text costs each turn, estimated (`facets`)
      facets: f, // what the card is: the shelf's `#facet` filter, the same function GET /cards rows read
    }, // leaves as JSON, which drops undefined
    greetings: card.greetings.map(shownGreeting),
    rules: card.rules,
    // the fiction's modules without their text: id, shown name, and the state condition that makes one a variant
    fiction: card.fiction.map(({ id, label, when }) => ({ id, label, when })),
    catalogs: catalogs.length ? catalogs : card.catalogs, // attachments by id as declared: a gallery draws them, a reader resolves a node's id
    ...(card.views?.length && { views: compileCardViews(card.views) }),
    ...(card.media !== undefined && { media: card.media }),
    layer: shown(resolved),
    timelineKey: timelineKey(card, rows, resolved),
  }
}

/** The title of every entry of the mounted pack, enabled or not, by the `<pack>/<entry>` id an invocation names, with
 *  the names in force: what an invoked pack face's chip on a past turn is called (`toTimeline`). Read off the raw
 *  rows, never `Resolved.entries` (enabled entries only), so turning an entry off does not blank its history. */
export const packTitles = (rows: Rows, names: Resolved["names"]): Readonly<Record<string, string>> =>
  Object.fromEntries(
    (rows.pack?.entries ?? []).flatMap((e) =>
      e.title === undefined ? [] : [[`${rows.pack!.id}/${e.id}`, expand(e.title, names).trim()]],
    ),
  )

/** Media bindings read a product's shape (media.ts `projectNodeMedia`), whatever its role: a bound chronicle stays. */
const mediaBound = (card: Card) =>
  new Set([
    ...(card.media?.illustrations ?? []).map((b) => b.product),
    ...(card.media?.bgm ? [card.media.bgm.product] : []),
  ])
/** A product as the timeline reads it: everything but the wording and the asking. Each stripped field is unread by
 *  `toTimeline` and what it calls (projection.ts `timelineNode`, media.ts, view-bindings.ts, derived.ts `node` /
 *  `state` / `context`); they read `id`, `role`, `shape` and a world product's `initial`. */
const timelineProduct = <P extends Product & { from?: string; rawText?: string }>(p: P) => {
  const {
    on: _on,
    text: _text,
    label: _label,
    trigger: _trigger,
    surface: _surface,
    fold: _fold,
    feed: _feed,
    recall: _recall,
    from: _from,
    rawText: _rawText,
    ...kept
  } = p
  return kept
}
const timelineProducts = (products: readonly (Product & { from?: string })[] | undefined, bound: ReadonlySet<string>) =>
  products?.filter((p) => p.role !== "chronicle" || bound.has(p.id)).map(timelineProduct)

/** What decides `timeline()` for a card under the player's rows, as an opaque digest: two equal keys project every node
 *  the same, so a client compares keys with `===` and re-reads nodes only when they differ (`CardView.timelineKey`).
 *  Subtractive: the whole effective input (the card, the resolved layer, the raw pack entries' titles) goes in, less
 *  the fields shown to reach no projection: prompt text (the card's own words, the lore's text, the frame, standing
 *  text, lexicon, quick inputs, format keys), the asking of products (`timelineProduct`), chronicle products no media
 *  binding reads, and the resolved pack entries, whose only reader is the chip title, given by `packTitles`. A field
 *  not listed here stays in: one kept needlessly costs a node read, one stripped wrongly leaves a stale timeline. */
export const timelineKey = (card: Card, rows: Rows, resolved: Resolved = resolve(card, rows)): string => {
  const bound = mediaBound(card)
  const {
    title: _title,
    summary: _summary,
    creator: _creator,
    version: _version,
    source: _source,
    persona: _persona, // reaches the timeline as `names.user`, which stays
    fiction: _fiction,
    greetings: _greetings, // an opening's effects are on its turn
    passages: _passages, // a passage is its turn
    director: _director,
    guard: _guard,
    lexicon: _cardLexicon, // read only into the resolved layer's lexicon, stripped below
    lore,
    products,
    ...cardKept
  } = card
  const {
    standing: _standing,
    frame: _frame,
    tail: _tail,
    lexicon: _lexicon,
    snippets: _snippets,
    format: _format,
    dropped: _dropped,
    holes: _holes,
    entries: _entries,
    products: layerProducts,
    ...layerKept
  } = resolved
  return bytesToHex(
    sha256(
      utf8ToBytes(
        canonicalJson({
          card: {
            ...cardKept,
            lore: lore.map(
              ({ title: _t, summary: _s, text: _x, layers: _l, sections: _c, ...kept }) => kept, // the gate's inputs stay
            ),
            products: timelineProducts(products, bound),
          },
          layer: { ...layerKept, products: timelineProducts(layerProducts, bound) },
          packTitles: packTitles(rows, resolved.names),
        }),
      ),
    ),
  )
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
  card: Card
  rows: () => Rows // the player's rows on this card, read on every request (library.ts)
  /** The model each stage runs on (provider `bind`), asked on every call like `hat`: the library's routing, in force
   *  from the next request. lookup and check can take a light model; record answers readouts (state judgement), not
   *  pure extraction: never route it down by default. */
  model: (phase: Phase, onExchange?: OnExchange) => Model
  /** The decision model, read per check like `model` (library.ts: the saved config when enabled); none = check runs on
   *  its language model alone. A throw here (a config missing its key) is a failed fast pass, not a failed turn. */
  decision?: (onExchange?: OnExchange) => DecisionModel | undefined
  store?: Log.Store<Turn> // the log's persistence; none = in memory
  hat?: (id: string) => Hat | undefined // a connection's hat by id, read per request (library.ts); none = no hat
  // the fold boundary, a value or read on every fold (library.ts: the narrate model's window, so a routing edit is in
  // force from the next request); tests pass a small budget to fold short scripted prose
  policy?: Policy | (() => Policy)
}) => {
  const rpg = makeCard(card.rules)
  const cardLore = activeLore(card).map((e) => ({ ...e, source: "card" as const, ...gateOf(e.id, e.offer) }))
  /** Resolve one request's rows and card lore. Pack resources bypass the story disclosure
   *  engine, so a same-named Pack can never unlock card lore. Historical text lives on turns. */
  let now:
    | {
        RT: ResolvedTrace
        R: Resolved
        I: Lore<Paths, readonly string[]>
        packNames: Record<string, string>
        packTitles: Readonly<Record<string, string>>
        catalogs: readonly Catalog[]
      }
    | undefined
  const currentResolved = () => {
    if (now) return now
    const rawRows = rows()
    const RT = resolveWithTrace(card, rawRows, { cardId: card.id })
    const R = RT.resolved
    const I = makeLore<Paths, readonly string[]>(namedLore(cardLore, R.names))
    const packNames = rawRows.pack ? { [rawRows.pack.id]: rawRows.pack.name } : {}
    const catalogs = catalogsOf(card, rawRows)
    return (now = { RT, R, I, packNames, packTitles: packTitles(rawRows, R.names), catalogs })
  }
  const layer = () => currentResolved().R
  const layerTrace = () => currentResolved().RT
  const packNames = () => currentResolved().packNames
  const catalogs = () => currentResolved().catalogs
  const L = () => currentResolved().I
  const fresh = () => void (now = undefined)
  /** The card's own text with the names in force: a hole nothing fills stays as written (names.ts). */
  const named = (text: string) => expand(text, layer().names)
  const held = Log.hold<Turn>(store)
  for (const t of held.log.nodes.values())
    if (!t.settlementStatus || !t.changes || !t.deliveries || !t.opportunities)
      throw new Error(
        "unsupported story format (requires transactions and delivery snapshots); export or migrate it before opening",
      )
  const chain = (id: NodeId | null) => Log.chain(held.log, id)
  const turnOf = (id: NodeId) => Log.get(held.log, id)
  let seeds = [...held.log.nodes.values()].reduce((n, t) => t.beats.reduce((n, b) => Math.max(n, b.seed), n), seed)
  let policy: Policy | undefined // one read for a synchronous snapshot; never retained across requests
  const policyOf = () => (typeof P === "function" ? P() : P)

  const views = compileCardViews(card.views)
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
  const derived = makeDerived({
    catalogs: catalogs(),
    rpg,
    L,
    lore: activeLore(card),
    packs: () => layer().entries,
    heading: card.heading,
    products,
    policy: () => policy ?? policyOf(),
  })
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
  const resolveModel = (phase: Phase, observe: OnExchange) => configured(() => modelFor(phase, observe))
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
      const M = yield* resolveModel(phase, emit.observe(phase))
      const msgs = messages(M)
      // effort and the output ceiling are the bound model entry's own: the harness names neither (an unset one sends
      // nothing), since a thinking model's reasoning counts against any ceiling the harness would pick
      const model = nameOf(M.model)
      const r = yield* object(M, schema, msgs, {
        name: phase,
        effort: M.effort,
        maxOutputTokens: M.maxOutputTokens,
      }).pipe(Effect.tapError((e) => emit({ ...failedCall(phase, msgs, model, t0, e), ...about })))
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
      const M = yield* resolveModel(phase, emit.observe(phase))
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
        Effect.tapError((e) => report({ status: "failed", message: e.message, trace: e.trace }, e.usage, readFault(e))),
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
      settlementStatus: "committed",
      settlementVersion: 0,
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
  const saveProducts = (emit: Emit, nodeId: NodeId, got: Turn["products"]) => {
    const products = { ...turnOf(nodeId).products, ...got }
    return emit({ kind: "change", ...change(held.commit(Log.amend(held.log, nodeId, { products }))) })
  }
  // Decide the terminal / passage flags in the same write that closes settlement.
  // Once optional generation finishes or is cancelled, a pending passage can run.
  const closeScene = (parents: readonly Turn[], node: Turn): Turn => {
    if (!card.rules.over && !card.passages?.length) return node
    const settled = derived.at([...parents, node])
    const context = settled.context()
    if (rpg.over(settled.state, context)) return { ...node, end: "over" }
    if (
      node.end !== "over" &&
      !node.passage &&
      (node.parent !== null || node.input.text) &&
      card.passages?.some((p) => holds(p.when, context))
    )
      return { ...node, passageStatus: "pending" }
    return node
  }
  const afterScene = new Map<NodeId, Deferred.Deferred<void>>()
  /** `from` is where a sibling starts: lookup (a swipe), narrate (a reword: lookup, beats and brief kept from `base`),
   *  check (an edit: the player's prose stands in for the narrator's, check and record run over it). */
  const SIBLING = { lookup: "swipe", narrate: "reword", check: "edit" } as const
  const turn = (
    emit: Emit,
    parent: NodeId | null,
    submitted: Input,
    from: "lookup" | "narrate" | "check",
    base?: Turn,
    stop?: Stop,
    start?: readonly (typeof Effect_.Type)[], // a new root's opening (a dynamic greet); a sibling carries its base's
    transition?: Partial<Pick<Turn, "boundary" | "passage" | "end" | "products" | "changes">>,
  ): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      fresh()
      const input = base ? submitted : expandInput(submitted, layer().names)
      // no line and no note: nothing to run the narrator from (an act of nothing, or a sibling of an opening; an edit
      // of the prose alone starts at check and needs none)
      if (from !== "check" && !input.text.trim() && !input.note?.trim())
        return yield* new Rejected({ message: base ? `node ${base.id}: nothing to rerun` : "empty input" })
      const path = chain(parent)
      if (parent !== null && turnOf(parent).end === "over")
        return yield* new Rejected({ message: "terminal node cannot accept children" })
      if (path.some((t) => t.settlementStatus === "pending" || t.settlementStatus === "failed"))
        return yield* new Rejected({ message: "parent settlement must be completed or explicitly skipped" })
      if (
        path.some(
          (t) => (t.passageStatus === "pending" || t.passageStatus === "failed") && !(transition && t.id === parent),
        )
      )
        return yield* new Rejected({ message: "parent passage must be completed before continuing" })
      const seed = transition ?? base?.passageSeed
      const viewPath = seed ? passageView(path, { ...seed, boundary: transition?.boundary ?? base?.boundary }) : path
      const here = derived.at(viewPath)
      // the guard lines expanded, an unnamed hole as written: what the director and check read, and check's enum
      const guard = lines(card.guard, layer().names)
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
      const hasInput = !!(input.text || input.note || input.invoke?.length)
      const lookup = contextLookup(resources, latest([...resident, ...current, ...deliveries]))
      if (!reused && hasInput) {
        // One catalog view per turn (#168), two exclusive readers: a complete one goes to the decision model when there
        // is one, and its answer settles lookup alone; anything else (no decision model, a failed or blocked call, an
        // answer with no probability, an incomplete view) runs the LLM loop with the view in its first request.
        if (lookup.readable().length) {
          const view = lookup.catalog(input.text || input.note || "")
          const units = view.complete ? view.units : undefined
          const q = units && lookupQuestions({ scene: path.length ? proseOf(path.at(-1)!.reply) : "", input, units })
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
          deliveries.push(...lookup.delivered)
          looked.push(...lookup.disclosures)
        }
      }
      // decide → settle: one beat at most, the input's one action
      const beats: Beat[] = from !== "lookup" ? [...base!.beats] : []
      let end: Turn["end"] = from !== "lookup" ? base!.end : "end"
      if (hasInput && card.rules.actions.length && from === "lookup") {
        if (rpg.over(s0, opened)) end = "over"
        else {
          const d = yield* obj(
            emit,
            "decide",
            rpg.decideSchema(s0, opened),
            ask(opened, input, {
              stage: "decide",
              ledger: here.ledger(),
              state: JSON.stringify(s0),
              menu: rpg.menu(s0, opened),
            }),
          )
          if (d.next !== "end") beats.push({ next: d.next, chance: (d as { chance?: number }).chance, seed: ++seeds })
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
      const told = (ds: readonly (Disclosure & { text: string })[]): Told[] => ds.map(({ id, text }) => ({ id, text }))
      const openIds = [...new Set(open.map((d) => d.id))] // Literals(openIds) below: a duplicate must never reach it
      const briefed: Brief =
        from !== "lookup"
          ? base!.brief
          : card.director && open.length
            ? yield* obj(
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
              )
            : { must: [], may: openIds }
      const brief = briefed
      if (!reused) {
        // Freeze gate deliveries before the model runs. Reword/check reuse these exact bytes,
        // even if a card or pack changes after this turn.
        const revealed = [...disclosures, ...open.filter((d) => brief.must.includes(d.id) || brief.may.includes(d.id))]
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
      // narrate, streamed, with truncation recovery and at most one correction rewrite
      const fed = here.known(false, pre.world)
      const transcript = seed ? derived.at(path) : here
      const sum = transcript.summary()
      // No output cap by default: the model's own limit (128k on Haiku) is the ceiling. A cap is connection config.
      const M = yield* resolveModel("narrate", emit.observe("narrate"))
      const opts = { name: "narrate", maxOutputTokens: M.maxOutputTokens, effort: M.effort }
      // A stopped stream ends after the current pull without the `finish` part: the text so far is the reply, usage unknown.
      let cut = false
      const model = nameOf(M.model)
      const write = (
        msgs: Message[],
        delivery: ReturnType<typeof narrativeDelivery>,
        req: Pick<DetailedRequest, "wrap">,
        meta?: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo },
        priorParts: readonly { type: "text" | "reasoning"; text: string }[] = [],
      ) =>
        Effect.gen(function* () {
          yield* emit({ kind: "stage", phase: "narrate" })
          const t0 = Date.now()
          const marked = deliveryMeta(delivery, req)
          let callMeta:
            | ({
                trace?: readonly MessageTrace[]
                wireError?: WireErrorInfo
                out?: unknown
                usage?: Usage
              } & DeliveryMeta)
            | undefined = { ...meta, ...marked }
          return yield* writing(msgs, t0, delivery, marked, meta, priorParts, (extra) => {
            callMeta = { ...meta, ...marked, ...extra }
          }).pipe(Effect.tapError((e) => emit(failedCall("narrate", msgs, model, t0, e, callMeta))))
        })
      const writing = (
        msgs: Message[],
        t0: number,
        delivery: ReturnType<typeof narrativeDelivery>,
        marked: DeliveryMeta | undefined,
        meta: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo } | undefined,
        priorParts: readonly { type: "text" | "reasoning"; text: string }[],
        onReply: (extra: { out?: unknown; usage?: Usage }) => void,
      ) =>
        Effect.gen(function* () {
          const invalid = checkDeliver(delivery, M, msgs)
          if (invalid) return yield* Effect.fail(invalid)
          const { parts, reply } = yield* streamed(M, msgs, {
            ...opts,
            ...delivery,
          })
          let text = ""
          let finished = false
          yield* Stream.runForEach(stop ? parts.pipe(Stream.haltWhen(stop)) : parts, (part) => {
            if (part.type === "text-delta") text += part.text
            if (part.type === "finish") finished = true
            return part.type === "text-delta" || part.type === "reasoning-delta"
              ? emit({ kind: "delta", part })
              : Effect.void
          })
          cut = !finished
          const r = cut
            ? {
                text,
                parts: [{ type: "text" as const, text }],
                usage: NO_USAGE,
                finishReason: "stop" as const,
              }
            : yield* reply
          if (!cut) {
            onReply({ out: r.text || undefined, usage: r.usage })
            if (r.finishReason === "content-filter") return yield* Effect.fail(contentFilterError(r, model))
            const willResume =
              priorParts.length === 0 &&
              r.finishReason === "length" &&
              M.prefill &&
              !delivery &&
              r.text.trim().length > 0
            if (!willResume) {
              const allParts = [...priorParts, ...r.parts]
              if (!proseOf(allParts).trim()) return yield* Effect.fail(emptyReplyError(r, model))
            }
          }
          yield* emit({
            kind: "call",
            phase: "narrate",
            msgs,
            out: r.text,
            usage: r.usage,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
            ...(meta?.trace && { trace: meta.trace }),
            ...(meta?.wireError && { wireError: meta.wireError }),
            ...marked,
          })
          return r
        })
      const narrate = (correction?: string) =>
        Effect.gen(function* () {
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
          const r = yield* write(prep.messages, delivery, prep, {
            trace,
            wireError: prep.wireError,
          })
          if (r.finishReason !== "length" || !M.prefill || delivery) return r.parts
          const r2 = yield* write(
            [...prep.messages, { role: "assistant", content: r.text }],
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
                  chars: r.text.length,
                  spans: [],
                },
              ],
            },
            r.parts,
          ) // resume with the partial as prefix
          return [...r.parts, ...r2.parts]
        })
      let reply = from === "check" ? base!.reply : yield* narrate()
      let fired: Disclosure[] = []
      let violated: string[] = []
      if (!cut && (guard.length > 0 || open.length > 0)) {
        // The decision model first, when there is one (decision.ts): it settles check only when every answer is clear.
        // Anything else (a middle answer, no probability, a failed or blocked call) runs the LLM check, whose verdict
        // stands whole; the prose is written by now, so the fast pass never fails the turn. Its call is on the trace.
        const fast = (text: string) => {
          const { state, questions } = checkQuestions({
            world: worldBlock(checkBackground(layer(), pre)),
            draft: text,
            rules: guard,
            open,
          })
          return decisionPass(emit, "check", state, questions, (answers) => {
            const v = checkVerdict(answers, guard, openIds, brief.must)
            return {
              lines: [...Object.entries(v.p.rules), ...Object.entries(v.p.open)].map(([label, p]) => ({ label, p })),
              ...(v.pass && { value: { fired: v.fired, violated: [] as string[] } }),
            }
          })
        }
        const llm = (text: string) =>
          obj(
            emit,
            "check",
            Check(openIds, guard),
            ask(pre, input, {
              stage: "check",
              rules: guard,
              open: told(open),
              must: brief.must,
              prose: text,
            }),
          ).pipe(
            Effect.map((c) => {
              const r = c as { fired?: readonly string[]; violated?: readonly string[] }
              return { fired: r.fired ?? [], violated: r.violated ?? [] }
            }),
          )
        const check = (text: string) => fast(text).pipe(Effect.flatMap((c) => (c ? Effect.succeed(c) : llm(text))))
        let c = yield* check(proseOf(reply))
        const missed = brief.must.filter((id) => !c.fired.includes(id))
        // the player's own prose (an edit) is never rewritten: its verdict is recorded and stands
        if (from !== "check" && (c.violated.length || missed.length)) {
          const again = yield* narrate(
            `${[...c.violated.map((r) => `rule "${r}"`), ...missed.map((m) => `missed MUST ${m}`)].join("; ")}`,
          )
          // A stop that fired while check ran halts the rewrite before its first character: the first draft stands,
          // stopped, with its verdict (the halted rewrite once became an empty stopped node).
          // A rewrite the player cut is not judged either (the first draft's verdict stands only when it stands).
          if (!cut || proseOf(again)) {
            reply = again
            c = cut ? { fired: [], violated: [] } : yield* check(proseOf(reply))
          }
        }
        fired = open.filter((d) => c.fired.includes(d.id)).map(({ id, layer }) => ({ id, layer }))
        violated = [...c.violated]
      }
      if (!cut && from !== "check" && !proseOf(reply).trim()) {
        return yield* Effect.fail(emptyReplyError({ finishReason: "stop", parts: reply }, nameOf(M.model)))
      }
      // polish: code scans the final prose for enabled lexicon entries; hit sentences go to one call
      // keyed by target id, and only the answers that differ from their sentence are spliced into the prose. Never on a
      // cut draft or the player's own prose (an edit), same as the correction. The other parts (reasoning) stand.
      const text = proseOf(reply)
      const targets = cut || from === "check" ? [] : scan(text, layer().lexicon)
      if (targets.length) {
        const out = yield* obj(
          emit,
          "polish",
          Schema.Struct(Object.fromEntries(targets.map((t) => [t.id, Schema.String]))),
          ask(pre, input, {
            stage: "polish",
            hints: targets.flatMap((t) => (t.hints.length ? [`${t.id}: ${t.hints.join("; ")}`] : [])),
            prose: marked(text, targets),
          }),
        )
        const polished = splice(text, targets, out)
        let first = true // the prose is the text parts joined: it goes back as the first, the others drop
        if (polished !== text)
          reply = reply.flatMap((p): Turn["reply"][number][] =>
            p.type !== "text" ? [p] : first ? ((first = false), [{ ...p, text: polished }]) : [],
          )
      }
      let node: Turn = {
        id: held.log.next,
        parent,
        input,
        read: disclosures,
        deliveries,
        opportunities: open,
        beats,
        answers: {},
        end: cut ? "stopped" : end,
        brief,
        reply,
        fired,
        violated,
        ...(opening && { opening }),
        ...(base && { sibling: SIBLING[from] }),
        settlementStatus: "pending",
        settlementVersion: 0,
        ...(base?.passage && { passage: true as const }),
        ...(base?.boundary && { boundary: true as const }),
        ...transition,
        ...(seed && { passageSeed: { products: seed.products ?? {}, changes: seed.changes ?? [] } }),
        changes: [],
        products: seed?.products ?? {},
      }
      fresh()
      const parents = chain(parent)
      let work: ReturnType<typeof recordWork> | undefined
      let failure: Rejected | undefined
      try {
        work = recordWork(parents, node)
        if (!work.picks.length && !work.questions)
          node = closeScene(parents, { ...node, settlementStatus: "committed" })
      } catch (cause) {
        // Keep the generated reply recoverable even if the card's settlement context cannot be evaluated.
        failure = new Rejected({ message: cause instanceof Error ? cause.message : String(cause) })
        node.settlementStatus = "failed"
        node.settlementError = failure.message
      }
      const c = held.commit(Log.add(held.log, node))
      // Once the passage exists, its own settlement owns recovery. The parent is no longer blocked.
      if (transition && parent !== null) {
        const completed = held.commit(
          Log.amend(held.log, parent, { passageStatus: "committed", settlementError: undefined }),
        )
        yield* emit({ kind: "change", ...change(completed) })
      }
      yield* emit({ kind: "change", ...change(c) })
      if (failure) return yield* failure
      if (!work) return
      const settlement =
        node.settlementStatus === "pending"
          ? settleRecord(emit, node.id, { work, parents, node: c.node! })
          : Effect.void
      if (work.theaters.length) {
        const snapshot = work
        const cancel = yield* Deferred.make<void>()
        afterScene.set(node.id, cancel)
        const generate = Effect.forEach(
          work.theaters,
          (p) =>
            theater(emit, p, node, snapshot, "auto").pipe(
              Effect.flatMap((got) => (Object.keys(got).length ? saveProducts(emit, node.id, got) : Effect.void)),
              Effect.catchTag("tavern/ModelError", () => Effect.void),
            ),
          { concurrency: 4, discard: true },
        ).pipe(Effect.raceFirst(Deferred.await(cancel)))
        const [result] = yield* Effect.all([Effect.result(settlement), generate], { concurrency: 2 }).pipe(
          Effect.ensuring(Effect.sync(() => afterScene.delete(node.id))),
        )
        yield* Effect.fromResult(result)
      } else yield* settlement
      if (turnOf(node.id).passageStatus === "pending") yield* pass(emit, node.id)
    })
  const attempts = new Map<NodeId, Deferred.Deferred<void>>()
  const settleRecord = (
    emit: Emit,
    nodeId: NodeId,
    prepared?: { work: ReturnType<typeof recordWork>; parents: readonly Turn[]; node: Turn },
  ): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (!prepared) fresh()
      const original = turnOf(nodeId)
      if (
        original.settlementStatus === "committed" &&
        (original.passageStatus === "pending" || original.passageStatus === "failed")
      ) {
        yield* pass(emit, nodeId)
        return
      }
      if (original.settlementStatus === "committed" || original.settlementStatus === "skipped")
        return yield* new Rejected({ message: "settlement is already closed; create a revision branch" })
      if (attempts.has(nodeId)) return yield* new Rejected({ message: "settlement is already running" })
      const path = chain(original.parent)
      const work =
        prepared?.node === original && prepared.parents.every((p, i) => path[i] === p)
          ? prepared.work
          : recordWork(path, original)
      const attempt = crypto.randomUUID()
      const version = original.settlementVersion + 1
      const parentObjects = [...path]
      const live = () => {
        const t = held.log.nodes.get(nodeId)
        return (
          t?.settlementAttempt === attempt &&
          t.settlementVersion === version &&
          t.settlementStatus === "pending" &&
          parentObjects.every((p) => held.log.nodes.get(p.id) === p)
        )
      }
      const started = held.commit(
        Log.amend(held.log, nodeId, {
          settlementStatus: "pending",
          settlementVersion: version,
          settlementAttempt: attempt,
          settlementError: undefined,
        }),
      )
      const cancel = yield* Deferred.make<void>()
      attempts.set(nodeId, cancel)
      yield* Effect.gen(function* () {
        yield* emit({ kind: "change", ...change(started) })
        const rec = yield* record(emit, work.picks, work.context, work.view, work.pre, original, work.questions).pipe(
          Effect.raceFirst(Deferred.await(cancel).pipe(Effect.andThen(Effect.interrupt))),
        )
        if (!live()) return yield* new Rejected({ message: "stale settlement attempt" })
        const current = turnOf(nodeId)
        const closed = closeScene(path, {
          ...current,
          products: { ...current.products, ...rec.products },
          changes: [...current.changes, ...rec.changes],
          answers: rec.answers,
          settlementStatus: "committed",
          settlementAttempt: undefined,
          settlementError: undefined,
        })
        const c = held.commit(Log.amend(held.log, nodeId, closed))
        yield* emit({ kind: "change", ...change(c) })
        if (!prepared && closed.passageStatus === "pending") yield* pass(emit, nodeId)
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            attempts.delete(nodeId)
            if (held.log.nodes.get(nodeId)?.settlementAttempt === attempt) {
              const c = held.commit(
                Log.amend(held.log, nodeId, {
                  settlementStatus: "failed",
                  settlementAttempt: undefined,
                  settlementError: "record did not complete",
                }),
              )
              yield* emit({ kind: "change", ...change(c) })
            } else {
              const t = held.log.nodes.get(nodeId)
              if (t?.settlementStatus === "skipped" && t.settlementVersion === version + 1)
                yield* emit({ kind: "change", node: project(t), head: held.log.head }) // files the cancelled call after the skip
            }
          }),
        ),
      )
    })
  const sibling = (nodeId: NodeId, from: "lookup" | "narrate" | "check", patch?: Partial<Turn>, stop?: Stop) => {
    const original = turnOf(nodeId)
    const base = { ...original, ...patch, input: original.input }
    return emitting((emit) => turn(emit, base.parent, patch?.input ?? base.input, from, base, stop))
  }

  /** A greeting node: the card's opening as a root, with no player input; its `do` is the node's opening. */
  const greet = (
    g: Greeting,
    parent: NodeId | null = null,
    transition?: Partial<Pick<Turn, "boundary" | "passage" | "end" | "products" | "changes">>,
  ): Change => {
    fresh()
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
      settlementStatus: "committed",
      settlementVersion: 0,
      ...transition,
      ...(transition && {
        passageSeed: { products: transition.products ?? {}, changes: transition.changes ?? [] },
        changes: [],
      }),
    })
    derived.at(chain(parent)).settle(next[1].node!)
    return change(held.commit(next))
  }

  const transitions = new Map<NodeId, Deferred.Deferred<void>>()
  const pass = (emit: Emit, nodeId: NodeId): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (transitions.has(nodeId)) return yield* new Rejected({ message: "passage is already running" })
      const cancel = yield* Deferred.make<void>()
      transitions.set(nodeId, cancel)
      return yield* Effect.gen(function* () {
        const path = chain(nodeId)
        const here = derived.at(path)
        const p = card.passages?.find((p) => holds(p.when, here.context()))
        if (!p) return
        if (turnOf(nodeId).passageStatus !== "pending") {
          const pending = held.commit(
            Log.amend(held.log, nodeId, { passageStatus: "pending", settlementError: undefined }),
          )
          yield* emit({ kind: "change", ...change(pending) })
        }
        const child = [...held.log.nodes.values()].find((t) => t.parent === nodeId && t.passage)
        if (child) {
          if (child.settlementStatus === "pending" || child.settlementStatus === "failed")
            yield* settleRecord(emit, child.id)
        } else {
          const snapshot = chain(nodeId)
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
          if (snapshot.some((t) => held.log.nodes.get(t.id) !== t))
            return yield* new Rejected({ message: "stale passage attempt" })
          const transition = {
            passage: true as const,
            ...(p.digest !== undefined && { boundary: true as const }),
            ...(p.end && { end: "over" as const }),
            products: Object.assign({}, digest.products, ...extras),
            changes: digest.changes,
          }
          if (p.note?.trim())
            yield* turn(emit, nodeId, { text: "", note: p.note }, "lookup", undefined, undefined, p.do, transition)
          else yield* emit({ kind: "change", ...greet(p, nodeId, transition) })
        }
        const done = held.commit(
          Log.amend(held.log, nodeId, { passageStatus: "committed", settlementError: undefined }),
        )
        yield* emit({ kind: "change", ...change(done) })
        const landed = [...held.log.nodes.values()].find((t) => t.parent === nodeId && t.passage)!
        yield* emit({ kind: "change", node: project(landed), head: held.log.head })
      }).pipe(
        Effect.raceFirst(Deferred.await(cancel).pipe(Effect.andThen(Effect.interrupt))),
        Effect.ensuring(
          Effect.gen(function* () {
            transitions.delete(nodeId)
            if (held.log.nodes.get(nodeId)?.passageStatus === "pending") {
              const failed = held.commit(
                Log.amend(held.log, nodeId, { passageStatus: "failed", settlementError: "passage did not complete" }),
              )
              yield* emit({ kind: "change", ...change(failed) })
            }
          }),
        ),
      )
    })

  const cancelRecord = (nodeId: NodeId): boolean => {
    const theater = afterScene.get(nodeId)
    const record = transitions.get(nodeId) ?? attempts.get(nodeId)
    if (theater) Deferred.doneUnsafe(theater, Effect.void)
    if (record) Deferred.doneUnsafe(record, Effect.void)
    return !!(record || theater)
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
    const titles = currentResolved().packTitles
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
    greet,
    /** The greet action: greeting `greeting` (0 by default; none on a card without greetings, when a note is given), with
     *  the player's `opening` (effects on `start` fields only) after its `do` and the player's `note` after its own.
     *  A greeting with text and no note is the static root above; otherwise node 0 is narrated from the note on the
     *  opened state, its text never prepended. */
    begin: (
      a: { greeting?: number; opening?: readonly (typeof Effect_.Type)[]; note?: string },
      stop?: Stop,
    ): Events => {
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
      fresh()
      // text and note count when they say something (lint `empty-greeting` reads them the same way)
      const note = [g.note?.trim() && g.note, a.note?.trim() && a.note].filter(Boolean).join("\n\n")
      if (g.text?.trim() && !note)
        return Stream.succeed<Event>({ kind: "change", ...greet({ ...g, ...(opening.length && { do: opening }) }) })
      return emitting((emit) =>
        turn(emit, null, { text: "", note }, "lookup", undefined, stop, opening.length ? opening : undefined),
      )
    },
    cancelRecord,
    retryRecord: (nodeId: NodeId): Events => emitting((emit) => settleRecord(emit, nodeId)),
    skipRecord: (nodeId: NodeId, onCommit?: (change: Change) => void): Change => {
      const t = turnOf(nodeId)
      const passage = t.passageStatus === "pending" || t.passageStatus === "failed"
      if (!passage && t.settlementStatus !== "pending" && t.settlementStatus !== "failed")
        throw new Rejected({ message: "settlement is already closed" })
      const patch = passage
        ? { passageStatus: "skipped" as const }
        : {
            settlementStatus: "skipped" as const,
            settlementVersion: t.settlementVersion + 1,
            settlementAttempt: undefined,
          }
      const c = change(held.commit(Log.amend(held.log, nodeId, { ...patch, settlementError: undefined })))
      // Interrupting the passage can close its stream synchronously.
      onCommit?.(c)
      cancelRecord(nodeId)
      return c
    },
    context: (nodeId: NodeId | null) => {
      fresh()
      return derived.at(chain(nodeId)).context()
    },
    /** The entries a turn under `nodeId` could look up, as catalog lines: unlocked, model-readable, not in the request
     *  (context.ts `units`; the instrument bin/decision-lookup.ts asks them). */
    readable: (nodeId: NodeId | null) => {
      fresh()
      return derived.at(chain(nodeId)).lookup().units()
    },
    activeContext: (nodeId: NodeId | null): ActiveContextView => {
      if (nodeId !== null && !held.log.nodes.has(nodeId)) throw new Rejected({ message: "no node " + nodeId })
      fresh()
      const here = derived.at(chain(nodeId))
      const state = here.context()
      return {
        worldState: state,
        playerCatalog: here.playerCatalog(),
        products: expandedWorld(state),
      }
    },
    projectTimeline: (n: Node): TimelineNode => toTimeline(chain(n.parent), n),
    timelineNode: (id: NodeId): TimelineNode => {
      fresh()
      const path = chain(id)
      return toTimeline(path.slice(0, -1), derived.at(path).node(false))
    },
    timeline: (): Log.Snapshot<TimelineNode> => {
      fresh()
      return {
        nodes: [...held.log.nodes.values()].map((t) => {
          const path = chain(t.id)
          return toTimeline(path.slice(0, -1), derived.at(path).node(false))
        }),
        head: held.log.head,
        next: held.log.next,
      }
    },
    detail: (id: NodeId) => {
      fresh()
      const t = turnOf(id)
      return turnDetail(derived.at(chain(id)).node(false), derived.at(chain(t.parent)).state, card.rules)
    },
    node: (id: NodeId): Node => {
      fresh()
      return project(turnOf(id))
    },
    /** Complete in-process snapshot for runtime consumers; HTTP uses timeline(). */
    snapshot: (): Log.Snapshot<Node> => {
      fresh()
      policy = policyOf()
      try {
        return { nodes: [...held.log.nodes.values()].map(project), head: held.log.head, next: held.log.next }
      } finally {
        policy = undefined
      }
    },
    /** The log as it stands: head, and every turn by id. */
    get log() {
      return held.log
    },
    /** Head moves to a version's newest leaf (its whole follow-up comes back), or to null: an empty line. */
    checkout: (id: NodeId | null): Change => {
      fresh()
      return moveHead(Log.checkout(held.log, id))
    },
    /** The card's openings, for the greet action: a new thread is a new root, so the client asks for one by index. */
    greetings: card.greetings,
    /** A node and its descendants gone for good: deleting a thread is dropping its root. */
    drop: (id: NodeId): Change => {
      fresh()
      return moveHead(Log.drop(held.log, id))
    },
    /** The card's rules as data, for a client that draws state: field bounds and options, action ids. Static per session. */
    rules: card.rules,
    /** The card's name and size (`cardView`). Static per session. */
    meta: cardView(card).meta,
    /** The layer as it stands: what a next request stands on, read fresh. */
    get layer(): Resolved {
      fresh()
      return layer()
    },
    /** The player's turn: a child of `parent` (null for a root), every stage the card declares. */
    act: (parent: NodeId | null, input: Input, stop?: Stop): Events =>
      emitting((emit) => turn(emit, parent, input, "lookup", undefined, stop)),
    // Siblings: the same input under the same parent, started at a later stage. Nothing of the original is reused
    // except what the stage order already fixed before the start point.
    swipe: (nodeId: NodeId, stop?: Stop): Events => sibling(nodeId, "lookup", undefined, stop),
    /** A rewrite may carry a word to the narrator ("plainer"): it joins the input's note, this sibling's only. */
    reword: (nodeId: NodeId, note?: string, stop?: Stop): Events => {
      const i = turnOf(nodeId).input
      fresh()
      const joined = [i.note, note && named(note)].filter(Boolean).join("\n")
      return sibling(nodeId, "narrate", joined ? { input: { ...i, note: joined } } : undefined, stop)
    },
    /** The player rewrites the prose, or their own line under it, or both: a sibling carrying the new text, with check
     *  and record run over it, so what enters the record is only what the edit fired and answered (README §5 direction
     *  3). Revising the line while keeping the prose is for a change of wording, not of what happened: the beats stay. */
    edit: (nodeId: NodeId, patch: { text?: string; input?: Input }): Events => {
      if (patch.text === undefined && !patch.input)
        return Stream.fail(new Rejected({ message: `node ${nodeId}: nothing to edit` }))
      fresh()
      const { id: _, ...t } = turnOf(nodeId)
      // an opening (no line, no note): there is nothing for check or record to read the prose against, so the sibling
      // root is the greeting with the player's prose in its place, its effects kept, and no call is made
      if (!patch.input && !t.input.text && !t.input.note && !t.input.invoke?.length)
        return emitting((emit) =>
          emit({
            kind: "change",
            ...change(
              held.commit(Log.add(held.log, { ...t, reply: [{ type: "text", text: patch.text! }], sibling: "edit" })),
            ),
          }),
        )
      return sibling(nodeId, "check", {
        ...(patch.text !== undefined && { reply: [{ type: "text", text: patch.text }] }),
        ...(patch.input && { input: expandInput(patch.input, layer().names) }),
      })
    },
    /** The player sets fields on a node (a status bar's +/-): effects appended to the node's `adjust`, validated against
     *  the card's bounds and enums now, replayed in the fold after everything the turn itself did. Every descendant sees
     *  it. A value outside the field throws and leaves the node as it was. */
    setField: (nodeId: NodeId, effects: readonly (typeof Effect_.Type)[]): Change => {
      fresh()
      const t = turnOf(nodeId)
      if (effects.some((e) => "event" in e)) throw new Rejected({ message: "setField cannot emit events" })
      const current = derived.at(chain(nodeId)).context()
      const world = worldEffects(products(), catalogs(), current.world, true)
      try {
        rpg.apply(current.fields, effects, world.write)
      } catch (cause) {
        if (Schema.isSchemaError(cause)) throw new Rejected({ message: cause.message })
        throw cause
      }
      const adjust = [...(t.adjust ?? []), ...effects]
      const amended = Log.amend(held.log, nodeId, { adjust, settlementVersion: t.settlementVersion + 1 })
      const next = amended[0]
      const affected = new Set([nodeId])
      for (const t of [...next.nodes.values()].sort((a, b) => a.id - b.id)) {
        if (t.id !== nodeId && (t.parent === null || !affected.has(t.parent))) continue
        derived.at(Log.chain(next, t.parent)).settle(t)
        affected.add(t.id)
      }
      return { ...change(held.commit(amended)), invalidated: [...affected].filter((id) => id !== nodeId) }
    },
    /** A player action on a node: ask for one product (on or off) over that node's scene, and keep it on the node. Not a
     *  turn, not in the transcript; replay reads it back like any recorded output. The first instance is the "inner
     *  forum" kind of card (docs/card-reading-2.md §2). */
    demand: (nodeId: NodeId, productId: ProductId): Events => {
      fresh()
      const t = turnOf(nodeId)
      if (t.settlementStatus === "pending" || t.settlementStatus === "failed")
        return Stream.fail(new Rejected({ message: "finish or skip settlement before requesting theater" }))
      const p = products().find((x) => x.id === productId)
      if (!p) return Stream.fail(new Rejected({ message: `${productId}: not a product of this card` }))
      if (p.role !== "theater")
        return Stream.fail(new Rejected({ message: "demand is only available for theater products" }))
      return emitting((emit) =>
        Effect.gen(function* () {
          const up = chain(t.parent)
          const work = sceneContext(up, t)
          const got = yield* theater(emit, p, t, work, "demand")
          yield* saveProducts(emit, nodeId, got)
        }),
      )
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
  Schema.Struct({ kind: Schema.Literal("retryRecord"), node: NodeId }),
  Schema.Struct({ kind: Schema.Literal("skipRecord"), node: NodeId }),
  Schema.Struct({ kind: Schema.Literal("swipe"), node: NodeId }),
  Schema.Struct({ kind: Schema.Literal("reword"), node: NodeId, note: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("edit"),
    node: NodeId,
    text: Schema.optionalKey(Schema.String), // the prose rewritten
    input: Schema.optionalKey(InputSchema), // the player's line revised, the prose kept
  }),
  Schema.Struct({ kind: Schema.Literal("setField"), node: NodeId, effects: Schema.Array(Effect_) }),
  Schema.Struct({ kind: Schema.Literal("demand"), node: NodeId, product: ProductId }),
])
export type Action = typeof Action.Type
export const decodeAction = Schema.decodeUnknownSync(Action)
/** One action, one stream, whatever its kind: the synchronous ones become a single `node` event. */
export const perform = (s: Session, a: Action, stop?: Stop): Events =>
  Stream.suspend(() => {
    const node = "node" in a ? a.node : a.kind === "act" ? a.parent : undefined
    if (node != null && !s.log.nodes.has(node)) return Stream.fail(new Rejected({ message: "no node " + node }))
    try {
      switch (a.kind) {
        case "act":
          return s.act(a.parent === undefined ? s.log.head : a.parent, a.input, stop)
        case "greet":
          return s.begin(a, stop)
        case "checkout":
          return Stream.succeed<Event>({ kind: "change", ...s.checkout(a.node) })
        case "retryRecord":
          return s.retryRecord(a.node)
        case "skipRecord":
          return Stream.succeed<Event>({ kind: "change", ...s.skipRecord(a.node) })
        case "swipe":
          return s.swipe(a.node, stop)
        case "reword":
          return s.reword(a.node, a.note, stop)
        case "edit":
          return s.edit(a.node, a)
        case "setField":
          return Stream.succeed<Event>({ kind: "change", ...s.setField(a.node, a.effects) })
        case "demand":
          return s.demand(a.node, a.product)
      }
    } catch (cause) {
      if (cause instanceof Rejected) return Stream.fail(cause)
      throw cause
    }
  })
