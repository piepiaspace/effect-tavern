// One story's log, public projections and action protocol. Each action captures a fresh assembly.
// The turn and its single-stage actions share the pipeline in pipeline/run.ts.
import { HatId, ModelId, NodeId, ProductId, ProviderId, ResourceId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { timelineNode, turnDetail, type ActiveContextView, type TimelineNode } from "./projection.ts"
import {
  type OnExchange,
  type Exchange,
  ModelError,
  type Message,
  type Model,
  type Part,
  type Usage,
  type BoundDecision,
  type Fault,
} from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import { Effect_, type Beat, type Card } from "./card.ts"
import { derivedFor, makeTurnMemoCore, type Node } from "./derived.ts"
import type { Hat } from "./fragment.ts"
import { policyFor, type Policy } from "./history.ts"
import type { Input, Turn as TurnOf } from "./journal.ts"
import { PostStageId, PatchStageId } from "./stage-state.ts"
import { unsignalled, type TurnSignal } from "./pipeline/signal.ts"
import * as Log from "./log.ts"
import { shown, type Resolved, type Rows } from "./layer.ts"
import { assemble, prepareCard, preparedOf, type Assembly, type PreparedCard } from "./assembly.ts"
import { residency, viewMount } from "./view-shell.ts"
import { displayedImages, viewBindings } from "./view-bindings.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import { expandInput } from "./names.ts"
import type { MessageTrace, WireErrorInfo, WrapTrace } from "./trace.ts"
import type { Product } from "./product.ts"
import { worldEffects, worldValue } from "./world.ts"
import { pipelineFor } from "./pipeline/run.ts"
import { storyLog } from "./pipeline/story.ts"
import { emitting } from "./pipeline/events.ts"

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
/** Runs an action's stream and gives back the node it ended with. */
export const outcome = <E>(events: Stream.Stream<Event, E>): Effect.Effect<Turn, E> =>
  Stream.runLast(events.pipe(Stream.filter((event) => event.kind === "change"))).pipe(
    Effect.map((last) => {
      if (last._tag === "None" || last.value.kind !== "change" || !last.value.node)
        throw new Error("action ended without a node")
      return last.value.node.turn
    }),
  )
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
  /** The install's enabled Decision connection, resolved on demand with the caller's exchange observer. */
  decision?: (onExchange?: OnExchange) => BoundDecision | undefined
  store?: Store // the log's persistence, with the calls filed beside each node; none = in memory
  hat?: (id: string) => Hat | undefined // a connection's hat by id, read per request (library.ts); none = no hat
  // the fold boundary, a value or read on every fold (library.ts: the narrate model's window, so a routing edit is in
  // force from the next request); tests pass a small budget to fold short scripted prose
  policy?: Policy | (() => Policy)
}) => {
  const fixed = typeof card === "function" ? undefined : prepareCard(card, 0)
  const getPrepared = typeof card === "function" ? card : () => fixed!
  const story = storyLog(store, seed)
  const { held, chain, turnOf, rest, commit } = story
  let policy: Policy | undefined // one read for a synchronous snapshot; never retained across requests
  const policyOf = () => (typeof P === "function" ? P() : P)
  const core = makeTurnMemoCore()

  /** Everything one assembly decides, over the story's state. A turn takes one before its stream starts and keeps it
   *  through record, its theaters and its passage; a synchronous read takes one per call. */
  const scope = (A: Assembly) => {
    const derived = derivedFor(core, A, () => policy ?? policyOf())
    const pipeline = pipelineFor(A, story, derived, { model: modelFor, decision: decisionFor, hat })
    const { card, products, catalogs, layer, change } = pipeline
    const views = A.prepared.views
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
      // Earlier journals only prove interruption when the narrator itself stopped.
      if (!node.recordTargets && !node.stages?.record && node.end === "stopped")
        node.recordTargets = pipeline.recordTargets(parents, n.turn)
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

    return { ...pipeline, moveHead, expandedWorld, toTimeline }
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
  const sameValue = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false
      return true
    }
    if (Array.isArray(b)) return false
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    const oa = a as Record<string, unknown>
    const ob = b as Record<string, unknown>
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i]
      if (!Object.prototype.hasOwnProperty.call(ob, k) || !sameValue(oa[k], ob[k])) return false
    }
    return true
  }
  const sameFlags = (a: readonly (boolean | undefined)[] | undefined, b: readonly { on?: boolean }[] | undefined) => {
    if (!a) return !b
    if (!b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i].on) return false
    return true
  }
  /** The request's assembly: the card's latest version under the player's rows as they stand now. */
  const assembly = () => {
    const prepared = getPrepared()
    const r = rows()
    if (
      cachedAssembly &&
      cachedAssembly.prepared === prepared &&
      (!fixed || sameFlags(cachedAssembly.onFlags, fixed.card.products)) &&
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
      onFlags: fixed?.card.products?.map((p) => p.on),
      value,
    }
    return value
  }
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
    runStage: (action: Extract<StageAction, { kind: "runStage" }>, signal: TurnSignal = unsignalled()): Events =>
      now().runStage(action, signal),
    skipStage: (node: NodeId, stage: PostStageId): Change => now().skipStage(node, stage),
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
      const { id: _, stages: __, rawProse: ___, stageRevision: _rev, beforeOver, ...t } = turnOf(nodeId)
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
                  Log.add(held.log, {
                    ...t,
                    end: beforeOver ?? t.end,
                    changes: [],
                    answers: {},
                    products: t.passageSeed?.products ?? {},
                    reply: [{ type: "text", text: patch.text! }],
                    sibling: "edit",
                  }),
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
/** One stage of a node: run it (`runStage`; a theater names the product it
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
