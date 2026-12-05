import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The client's state as atoms, fed by the wire's events. The log tree lives in `log`, a replica of the server's
// (src/log.ts: the same code, fed by the snapshot and by `change` events; head is where the reader is, and the server
// keeps it). `draft` is the node being written: its prose grows by `delta`; a narrate stage says where it streams (the
// runtime's `DraftTarget`): a rewrite opens a new draft beside the first draft it stands in for (that prose greyed as
// `prev` until the rewrite lands as its sibling), a passage one under the node it follows. A failed turn keeps its draft
// as a ghost under `error`.
import {
  isFreeChatCard,
  type CardView,
  type DepotRow,
  type StoryRow,
  type Persona,
  type CardRow as ShelfCard,
} from "@effect-tavern/runtime/src/library.ts"
export { FREE_CHAT_ID, isFreeChatCard } from "@effect-tavern/runtime/src/library.ts"
export type {
  CardView,
  DepotRow,
  DepotView,
  Origin,
  StoryRow,
  Persona,
  CardRow as ShelfCard,
} from "@effect-tavern/runtime/src/library.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
export type { Pair, Routing } from "@effect-tavern/runtime/src/session.ts"
import { emptyDraft, hasDraft, type DraftModel } from "./composition.ts"
import type { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import type { Names } from "@effect-tavern/provider/src/names.ts"
import type { Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import type {
  TimelineNode as Node,
  TimelineEvent as Event,
  Draft as SharedDraft,
  Attach,
  Failure,
} from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, createProjection } from "solid-js"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { closable, type Closable } from "./back.ts"
import { type Key, t } from "./i18n.ts"

export const stageNames: Record<Phase, Key> = {
  lookup: "settings.stageLookup",
  decide: "settings.stageDecide",
  direct: "settings.stageDirect",
  narrate: "settings.stageNarrate",
  check: "settings.stageCheck",
  polish: "settings.stagePolish",
  record: "settings.stageRecord",
}

export type Id = NodeId
export type Draft = SharedDraft & { composition?: DraftModel; thinking?: boolean }
export type { Attach, Failure } from "@effect-tavern/runtime/src/projection.ts"
export type Wire = Event | ({ kind: "error" } & Failure) | Attach | { kind: "streamEnd" }

export { registry }
export const log = Atom.make<L.Log<Node>>(L.of<Node>())
export const draft = Atom.make<Draft | null>(null)
/** A draft is open, and the node it hangs under (`undefined` with none; `null` is a draft at the root). Prose streams
 *  into `draft` every frame: a reader that only asks whether one is open, or where, reads these and sleeps through it. */
export const drafting = Atom.make((get) => get(draft) !== null)
export const draftParent = Atom.make((get) => {
  const d = get(draft)
  return d ? d.parent : undefined
})
/** What the client draws the card by (GET /card): read once at open, before anything subscribes, hence keepAlive. */
export const card = Atom.make<CardView | null>(null).pipe(Atom.keepAlive)
/** The library (GET /stories, /personas, /cards/<id>/local): every card's stories and which is open (a story is one root's tree),
 *  the player's personas, and each card's local row (new-story pack and persona preferences, tags, names). Read at open. */
/** `current` is none on an empty library: the client is on the first card's page, no story yet. */
export const stories = Atom.make<{ current: StoryId | null; stories: readonly StoryRow[] } | null>(null).pipe(
  Atom.keepAlive,
)
type Library = { readonly current: StoryId | null; readonly stories: readonly StoryRow[] } | null
/** The card the open story plays: none with no story open. */
const activeStoryCard = (lib: Library = stories()): CardId | undefined =>
  lib?.current == null ? undefined : lib.stories.find((s) => s.id === lib.current)?.card
export const activeStoryMatchesCard = (cardId: string | null | undefined, lib: Library = stories()): boolean =>
  !!cardId && activeStoryCard(lib) === cardId
/** The open story's card as the reader draws it: `card` while it is that card, and the last such view while `card` is
 *  another one (a shelf card's page browsed over the reader), so the covered reader neither misreads the other card
 *  nor re-runs; none once the story plays another card or none is open. A keyed store: a refreshed card view lands
 *  as the leaves that changed (rows matched by `id`, a rule field by `path`), so a reader re-runs only for what it
 *  read, and a row keeps its identity for as long as its key. */
export const storyCard = Atom.inRoot(() => {
  // the story's card id, by value: the listing is a new object on every stage of a turn (`running`) and every read
  const own = createMemo(() => activeStoryCard(), { name: "storyCardId" })
  // the view drawn, by reference: a run that holds the same one (another card in `card`, the story's id settled
  // again) returns nothing and so reconciles nothing; only a new view is diffed into the store
  let held: CardView | null = null
  return createProjection<{ current: CardView | null }>(
    () => {
      const view = card()
      const id = own()
      const next = view && view.id === id ? view : held?.id === id ? held : null
      if (next === held) return
      held = next
      return { current: next }
    },
    { current: null },
    { key: (x: { id?: string; path?: string }) => x?.id ?? x?.path, name: "storyCard" },
  )
})
export const personas = Atom.make<readonly Persona[]>([]).pipe(Atom.keepAlive)
export const locals = Atom.make<Readonly<Record<string, Local>>>({}).pipe(Atom.keepAlive)
/** The player's settings (GET /providers, /secrets, /routing, /hats, /packs): the model providers, the key vault as hints,
 *  which (provider, model) runs each stage, the hats (提示词模板 in the UI), and the writing packs. */
export const providers = Atom.make<readonly Provider[]>([]).pipe(Atom.keepAlive)
/** Every card of the install (GET /cards, server shelf.ts): the sidebar's shelf (side.tsx, searched by query.ts), and
 *  what a persona's picks are named by. A row says how its card got here (`origin`); a new install has none. */
export const cards = Atom.make<readonly ShelfCard[]>([]).pipe(Atom.keepAlive)
/** Whether a card row, view, or card id is the built-in free-chat container (identified by origin, never by id alone). */
export const isFreeChat = (
  c: Pick<ShelfCard, "id" | "origin"> | string | null | undefined,
  shelf: readonly ShelfCard[] = registry.get(cards),
): boolean => {
  if (!c) return false
  if (typeof c !== "string") return isFreeChatCard(c)
  return Array.isArray(shelf) && shelf.some((x) => x.id === c && isFreeChatCard(x))
}
/** The installed built-in free-chat card row, if it has been lazily created. */
export const freeChatCard = (shelf: readonly ShelfCard[] = registry.get(cards)): ShelfCard | undefined =>
  Array.isArray(shelf) ? shelf.find(isFreeChatCard) : undefined
/** Display name of a card in the active locale: the built-in free-chat card follows the UI language. */
export const cardTitle = (
  c: Pick<ShelfCard, "id" | "title" | "origin"> | string | null | undefined,
  shelf: readonly ShelfCard[] = registry.get(cards),
): string => {
  if (!c) return ""
  if (isFreeChat(c, shelf)) return t("home.freeChat")
  return typeof c === "string" ? c : c.title
}
/** User character cards on the shelf, excluding the built-in free-chat container. */
export const characterCards = (shelf: readonly ShelfCard[]): readonly ShelfCard[] => shelf.filter((c) => !isFreeChat(c))
/** Per-home-tab draft text, keyed by tab id (cleared when the tab closes or submits a free chat). */
export const homeDrafts = Atom.make<Readonly<Record<number, string>>>({}).pipe(Atom.keepAlive)
export const setHomeDraft = (tabId: number, text: string): void =>
  registry.update(homeDrafts, (m) => {
    if (!text) {
      if (!(tabId in m)) return m
      const { [tabId]: _, ...rest } = m
      return rest
    }
    return m[tabId] === text ? m : { ...m, [tabId]: text }
  })
export const clearHomeDraft = (tabId: number): void => setHomeDraft(tabId, "")
/** Home tab ids currently creating a free-chat story, so another home tab stays interactive. */
export const homeSending = Atom.make<ReadonlySet<number>>(new Set<number>()).pipe(Atom.keepAlive)
/** The card libraries the install knows (GET /depots, server depot.ts): places cards can be taken from, none until the
 *  player adds one. What a library holds is read when it is opened (wire.ts `viewDepot`), never kept. */
export const depots = Atom.make<readonly DepotRow[]>([]).pipe(Atom.keepAlive)
export const secrets = Atom.make<readonly SecretView[]>([]).pipe(Atom.keepAlive)
/** The model-name table (GET /models/names), read through provider names.ts `lookup`: a model id's name, owner, family. */
export const names = Atom.make<Names>({}).pipe(Atom.keepAlive)
export const routing = Atom.make<Routing>({}).pipe(Atom.keepAlive)
export const defaultProxy = Atom.make<string | false | null>(null).pipe(Atom.keepAlive)
/** The decision model's connection (GET /decision; provider decision.ts): a second kind of model with its own address
 *  and key, never among the stage models. null until one is saved. */
export const decision = Atom.make<DecisionConfig | null>(null).pipe(Atom.keepAlive)
export const hats = Atom.make<readonly Hat[]>([]).pipe(Atom.keepAlive)
/** A writing pack as GET /packs lists it: `default` on the install's default pack (below every card, unless mounted). */
export type Pack = Layer & { readonly default?: boolean }
export const packs = Atom.make<readonly Pack[]>([]).pipe(Atom.keepAlive)
export const composition = Atom.make<DraftModel>(emptyDraft())
export const updateComposition = (patch: Partial<DraftModel>): void =>
  registry.update(composition, (d) => ({ ...d, ...patch }))
/** Daily input always lives in `input.text`; `note` is an optional per-turn direction on any card. */
export const boxesOf = (i: Input): { text: string; note: string } => ({ text: i.text, note: i.note ?? "" })
export const inputOf = (text: string, note: string): Input => ({
  text,
  ...(note && { note }),
})
export const stage = Atom.make<Phase | null>(null)
/** The prose is done and the turn settles (check, polish, record): the queue plays out. */
export const settling = (phase: Phase | null): boolean => phase === "check" || phase === "polish" || phase === "record"
/** The node the turn in flight is on once it is on one (the last it landed, or the node a stage action is about): a
 *  stage running there is the run's to say, never the node's (a node stores outcomes only). */
export const runNode = Atom.make<Id | null>(null)
/** The record running on `id` now. */
export const recording = Atom.make((get) => (id: Id) => get(working) && get(stage) === "record" && get(runNode) === id)
export const isRecordingNode = Atom.selector<Id>(() => (working() && stage() === "record" ? runNode() : null))
export const editing = Atom.make<Id | null>(null) // the node whose prose is a textarea in place (Edit), until sent or cancelled
export const isEditing = Atom.selector<Id>(() => editing())
/** The player's own line back in the composer (Revise): which node and field, and the draft it displaced, restored on cancel. */
export const revising = Atom.make<{
  node: Id
  field: "text" | "note"
  previous: DraftModel
} | null>(null)
export const isRevising = Atom.selector<Id>(() => revising()?.node ?? null)
export const error = Atom.make<(Failure & { node?: Id }) | null>(null)
export const isErrorNode = Atom.selector<Id>(() => error()?.node ?? null)
/** The turn's stream broke (the phone went to the background, the network dropped) and reading the story again failed
 *  too (turn.ts `reconnect`): the draft stays as it was, held, under a "connection lost" line with a retry. */
export const lost = Atom.make(false)
/** The node of an active demand, kept on failure so its row can show the error. */
export const demanded = Atom.make<Id | null>(null)
export const isDemanded = Atom.selector<Id>(() => demanded())
/** A turn in flight: a draft that is not the ghost of a failed one, or any stage running (a demand runs one with no
 *  draft, and two streams would interleave into one `apply` queue). What holds the composer, the story and a new root. */
export const openStreams = Atom.make(0)
export const working = Atom.make(
  (get) => get(openStreams) > 0 || (get(drafting) && get(error) === null) || get(stage) !== null,
)
/** A demand or a field edit updates the mounted HUD in place. A new turn waits for all record calls. */
export const latestViewsReady = Atom.make(
  (get) => !get(working) || get(demanded) !== null || (get(stage) === null && !get(drafting)),
)
/** The page over the reader: none, the card page, the Timeline, the settings, the Writing page (writing.tsx) or the
 *  Inspect page on one node. The reader stays mounted under it, so a turn in flight keeps streaming. "home" is no page
 *  over a story: the bottom of a home tab's stack (`isHome`), where a fresh start and "+" land (pages.ts, tabs.ts).
 *  "settings" is an install-wide layer over the canvas (App.tsx, settings.css), with its own three-column skeleton and
 *  a Back strip in `.shell-top`, returning to the page that opened it. "workshop" is the workshop's own list of the
 *  install's cards, on any tab; "manuscript" is one card open in it, the tab's card (workshop.tsx). */
export type Page =
  | "home"
  | "reader"
  | "card"
  | "workshop"
  | "manuscript"
  | "timeline"
  | "settings"
  | "writing"
  | "status"
  | "prompt-tree"
  | { inspect: Id }
/** A preview can inspect a different story on the same tab. Back restores the address the preview covered. */
export type PromptReturn = { page: "prompt-tree"; story: StoryId | null; card: CardId | null }
/** A tab on the top strip (#123): an address, not data. The story it reads (none: a card's
 *  page, home), the card it is on (its story's card when it has one), its page and the pages under it, and the
 *  reader's scroll as it was left. Every tab reads the one Reading in the slots (reading.ts); tabs.ts is the one
 *  writer of the list. A tab with neither a story nor a card is a home tab (home at the bottom of its stack). */
export interface Tab {
  id: number
  story: StoryId | null
  card: CardId | null
  page: Page
  under: (Page | PromptReturn)[]
  scroll?: number
}
export type Tabs = { list: readonly Tab[]; active: number }
/** A home tab: no story, no card; a card entered from it is pushed over its home (Back returns there), a story opened
 *  from it makes it that story's tab. */
export const isHome = (t: Pick<Tab, "story" | "card">): boolean => t.story === null && t.card === null
export const tabs = Atom.make<Tabs>({
  list: [{ id: 0, story: null, card: null, page: "home", under: [] }],
  active: 0,
}).pipe(Atom.keepAlive)
/** The active tab of the list as given. */
export const activeOf = (s: Tabs): Tab => s.list.find((t) => t.id === s.active)!
/** What the stage shows: the active tab's page, written through the tab (pages.ts). */
export const page = Atom.make((get) => activeOf(get(tabs)).page)
/** A missing record is actionable only on the visible reader's head. */
export const unsettledHead = Atom.make((get) => {
  if (get(page) !== "reader") return null
  const tree = get(log)
  const head = tree.head
  if (head === null) return null
  const node = tree.nodes.get(head)
  const targets = node?.recordTargets
  if (!targets || node.stages?.record) return null
  const view = storyCard.current
  return view?.rules?.readouts?.some((q) => targets.readouts.includes(q.id)) ||
    view?.layer.products.some(
      (p) => p.on && p.role !== "theater" && p.trigger !== "demand" && targets.products.includes(p.id),
    )
    ? head
    : null
})
export const isUnsettledHead = Atom.selector<Id>(() => unsettledHead())
/** The card the sidebar's workspace layer is on (#117): the active tab's card, its story's card or one browsed from
 *  the shelf (its page shown, no story of it yet). One source for the workspace and the card view. */
export const focus = Atom.make((get) => activeOf(get(tabs)).card).pipe(Atom.keepAlive)
/** Which of the sidebar's two depths shows: the global shelf when the active tab has no card, or the card's workspace
 *  when it has one. Derived from `focus`, so the sidebar and the stage never drift apart. */
export const layer = Atom.make<"shelf" | "workspace">((get) => (get(focus) === null ? "shelf" : "workspace")).pipe(
  Atom.keepAlive,
)

/** The reading line: root → head. */
const emptyPath: Node[] = []
export const path = Atom.make((get) => {
  const l = get(log)
  return l.head === null ? emptyPath : L.path(l)
})
/** Every parent's children indexed in one O(N) pass, sorted by id: `Section` reads siblings in O(1) instead of scanning the log. */
export const childrenByParent = Atom.make((get): ReadonlyMap<Id | null, readonly Node[]> => {
  const map = new Map<Id | null, Node[]>()
  for (const n of get(log).nodes.values()) {
    const bucket = map.get(n.parent)
    if (bucket) bucket.push(n)
    else map.set(n.parent, [n])
  }
  for (const bucket of map.values()) {
    if (bucket.length > 1) bucket.sort((a, b) => a.id - b.id)
  }
  return map
})
/** What the reader draws of the reading line: all of it, or down to a draft's parent while the draft is written (a
 *  sibling of a past turn cuts the line there; a root's draft leaves nothing above). */
export const drawn = (line: Node[], d: Pick<Draft, "parent"> | null): Node[] =>
  d ? line.slice(0, line.findIndex((n) => n.id === d.parent) + 1) : line
// The system's back cancels the edit, as Escape does (back.ts). It is a step only while the editor is on the page:
// `editing` outlives its node's place on the line (another version checked out above it, a draft written above it),
// and a step with no editor to close would be a back that does nothing. Registered here, ahead of the page stack
// (pages.ts imports this module), so a page opened over the reader is stepped out of first and the edit under it still
// counts. The line and the draft's parent are read only while an edit is open, and never the draft's prose: a streamed
// frame wakes nothing here (#248).
export const editCloser: Closable = {
  steps: () => {
    const id = editing()
    if (id === null) return 0
    const parent = draftParent()
    return drawn(path(), parent === undefined ? null : { parent }).some((n) => n.id === id) ? 1 : 0
  },
  close: () => registry.set(editing, null),
}
const offEditing = closable(editCloser)
import.meta.hot?.dispose(offEditing) // a hot reload registers the new module's own

/** The last node on the reading line and the one before it (its parent): what the header's dot, the Status table and
 *  the desktop's inline Record read. */
export const latest = Atom.make((get) => {
  const line = get(path)
  const node = line.at(-1)
  return node ? { node, prev: line.at(-2) } : null
})

/** A node's name in the chrome: its place on the reading line, or its id when it is off the line. */
export const turnOf = (line: readonly Node[], id: Id): string => {
  const i = line.findIndex((n) => n.id === id)
  return i >= 0 ? t("common.turnN", { n: i + 1 }) : `#${id}`
}

export const prose = (n: Node): string => n.prose

// Playout: Cherry Studio's adaptive jitter buffer (src/renderer/hooks/useSmoothStream.ts), as one module-level queue.
// Deltas arrive in bursts (token groups, SSE coalescing); they are queued as graphemes and released at the stream's
// sustained inbound rate — fast model fast, slow model slow — pulled toward a small cushion sized to the stalls this
// stream has shown (a decaying peak of gaps that dwarf its own cadence, clamped to FLOOR..CAP seconds), so a gap
// does not underrun into a stutter. Nothing is dropped: a backlog past the ceiling plays faster. One deviation: when
// the prose has ended (stage check) the rest plays out at the rate instead of being dumped in one frame.
const segmenter = new Intl.Segmenter()
const FLOOR = 0.08
const CAP = 0.8
const ARM_MIN = 250 // ms; a gap is a stall past max(this, ARM_FACTOR × the recent median gap)
const ARM_FACTOR = 6
const RELEASE = 6 // s; the armed cushion decays back toward FLOOR
const GAPS = 32
const RELAX = 0.3 // s; time constant of the pull toward the cushion
const BACKLOG = 400 // graphemes; hard latency ceiling against the live model
const MAX_DT = 100 // ms; a tab coming back from the background must not dump the queue
const SUSTAINED_MIN = 1000 // ms; floor under the rate's denominator (a first burst must not divide by ~0)
const play = {
  queue: [] as string[],
  head: 0,
  total: 0, // graphemes since the first chunk
  first: -1, // when the first chunk came
  last: 0, // last arrival
  seen: false, // the startup gap arms the cushion but stays out of the cadence samples
  gaps: [] as number[],
  stall: 0, // s; decaying peak of stall lengths
  credit: 0, // sub-grapheme playout budget carried between frames
  at: 0, // last frame
  frame: undefined as number | undefined,
  ended: true, // nothing more to play: the loop stops when the queue is empty
}
const queued = () => play.queue.length - play.head
const resetPlay = (ended = true) => {
  if (play.frame !== undefined) cancelAnimationFrame(play.frame)
  Object.assign(play, {
    queue: [],
    head: 0,
    total: 0,
    first: -1,
    last: 0,
    seen: false,
    gaps: [],
    stall: 0,
    credit: 0,
    at: 0,
    frame: undefined,
    ended,
  })
}
/** Discard prose left from a stream that can no longer be resumed. */
export const discardQueuedProse = (): void => {
  held = []
  resetPlay()
}
let readerCovered = false
const hiddenPage = () => typeof document !== "undefined" && document.hidden
const suspended = () => hiddenPage() || readerCovered
/** Suspend 60fps per-grapheme playout while the reader is covered by a full-stage page (Timeline, Settings, etc.). */
export const setReaderCovered = (covered: boolean): void => {
  readerCovered = covered
  if (covered) flushHiddenProse()
}
const appendProse = (text: string) =>
  registry.update(draft, (d) => (d ? { ...d, text: d.text + text, thinking: undefined } : d))

const enqueue = (chunk: string) => {
  if (!registry.get(draft)) return
  if (suspended()) {
    appendProse(chunk)
    return
  }
  const chars = Array.from(segmenter.segment(chunk), (x) => x.segment)
  if (chars.length === 0) return
  const now = performance.now()
  for (let i = 0; i < chars.length; i++) play.queue.push(chars[i])
  if (play.first < 0) play.first = now
  play.total += chars.length
  const prev = play.last
  play.last = now
  if (prev > 0) {
    const gap = now - prev
    if (play.seen) {
      play.gaps.push(gap)
      if (play.gaps.length > GAPS) play.gaps.shift()
    }
    const sorted = [...play.gaps].sort((a, b) => a - b)
    const median = sorted[sorted.length >> 1] ?? 0
    if (gap > Math.max(ARM_MIN, ARM_FACTOR * median)) play.stall = Math.max(play.stall, Math.min(gap / 1000, CAP))
  }
  play.seen = true
  play.frame ??= requestAnimationFrame(tick)
}
const tick = () => {
  play.frame = undefined
  drain()
  const q = play.queue
  const pending = queued()
  if (pending === 0) {
    if (!play.ended && play.last === 0) play.last = performance.now() // idling before the first token: that gap is the startup stall
    return
  }
  const now = performance.now()
  let count: number
  if (play.at === 0) {
    count = 1 // first frame: no rate yet, and a pile-up before the loop started must not land at once
  } else {
    const dt = Math.min(now - play.at, MAX_DT)
    const rate = (play.total / Math.max(now - play.first, SUSTAINED_MIN)) * 1000
    play.stall *= Math.exp(-dt / 1000 / RELEASE)
    const target = rate * Math.min(CAP, Math.max(FLOOR, play.stall))
    const adjusted = play.ended ? rate : rate + (pending - target) / RELAX
    if (adjusted > 0) {
      play.credit += (adjusted * dt) / 1000
      count = Math.floor(play.credit)
      play.credit -= count
    } else {
      count = 1 // drained below the cushion during a stall: keep dribbling rather than freeze
      play.credit = 0
    }
    if (pending - count > BACKLOG) count = pending - BACKLOG
  }
  play.at = now
  count = Math.min(count, pending)
  if (count > 0) {
    const text = q.slice(play.head, play.head + count).join("")
    play.head += count
    if (play.head >= q.length) {
      play.queue = []
      play.head = 0
    } else if (play.head >= 1024 && play.head * 2 >= q.length) {
      play.queue = q.slice(play.head)
      play.head = 0
    }
    appendProse(text)
  }
  if (queued() > 0 || held.length > 0) play.frame ??= requestAnimationFrame(tick)
}

// An event that arrives while graphemes are still queued waits behind them, so the stage, the rewrite, the node and an
// error never overtake the prose on screen (a fast model ends narrate with a cushion still to play). Deltas flow while
// nothing waits; behind a waiting event they wait too, in order.
let held: Wire[] = []
const flows = (e: Wire) => e.kind === "delta"
export const apply = (e: Wire): void => {
  // An attach is a full snapshot of server state. Anything queued before the disconnect is stale, including
  // streamEnd and events held behind unplayed graphemes, so the snapshot must start a new playout immediately.
  if (e.kind === "attach") {
    held = []
    applyNow(e)
    return
  }
  if (suspended()) flushHiddenProse()
  if (held.length || (queued() > 0 && !flows(e))) held.push(e)
  else applyNow(e)
}
const drain = () => {
  while (held.length && (queued() === 0 || flows(held[0]))) applyNow(held.shift()!)
}
/** Hidden or covered readers flush queued graphemes in one step without running the 60fps playout loop. */
export const flushHiddenProse = () => {
  if (!suspended() || (queued() === 0 && !held.length && play.frame === undefined)) return
  if (queued() > 0) appendProse(play.head === 0 ? play.queue.join("") : play.queue.slice(play.head).join(""))
  resetPlay(play.ended)
  drain()
}
export const updateTimeline = (e: L.Change<Node> & { updated?: readonly Node[] }) => {
  registry.update(log, (l) => {
    const next = L.apply(l, e)
    const previous = l.head !== null && l.head !== next.head ? next.nodes.get(l.head) : undefined
    if (!e.updated?.length && !previous?.latestContext) return next
    const nodes = new Map(next.nodes)
    if (previous?.latestContext) {
      const { latestContext: _, ...historical } = previous
      nodes.set(previous.id, historical)
    }
    for (const n of e.updated ?? []) nodes.set(n.id, n)
    return { ...next, nodes }
  })
}

/** The open story's row in the listing as its stream says (a stage, or the turn over): the server writes `busy` too,
 *  but the client reads it again only at a stream's end or the sidebar's poll, and a tab's dot must not wait. A story
 *  left mid-turn keeps its row as it was until the next listing. */
export const running = (phase: Phase | null): void =>
  registry.update(stories, (l) =>
    l?.current == null
      ? l
      : { ...l, stories: l.stories.map((s) => (s.id === l.current && s.busy !== phase ? { ...s, busy: phase } : s)) },
  )
const applyNow = (e: Wire): void => {
  switch (e.kind) {
    case "streamEnd":
      // the stage goes first: a read below flushes, and a demand released while its stage still showed would read as
      // a turn in flight and unmount the head's `latest` views
      registry.set(stage, null)
      registry.set(runNode, null)
      if (!registry.get(error)) {
        registry.set(demanded, null)
        // the run ended with a draft nothing landed (a stop that came before any prose): the line back in its box
        if (registry.get(draft)) {
          withdraw()
          clearDraft()
        }
      }
      running(null)
      return
    case "attach":
      // the turn as it stands: its prose so far drawn at once, the live deltas playing on from there (the switch here
      // reset the playout, so the loop is told the prose is still coming). `fresh` is the server's: an act's line that
      // fails from here goes back in the box, a swipe's or an edit's is already on its node. Re-attached after a lost
      // stream (turn.ts), the playout of the stream before starts over here too.
      resetPlay()
      registry.set(draft, e.draft)
      registry.set(stage, e.phase)
      registry.set(runNode, e.node ?? null)
      running(e.phase)
      if (e.phase === "narrate") play.ended = false
      return
    case "stage": {
      registry.set(stage, e.phase)
      running(e.phase)
      // A narrate names where its prose streams: the run's own opening draft (an act's line, its invocations) while
      // nothing of the run has landed; else a new draft there (a rewrite beside the first draft it stands in for, that
      // prose greyed as `prev`; a passage under the node it follows). A narrate with no target is a continuation
      // (session.ts prefill resume) and appends to the prose already written.
      if (e.phase === "narrate") {
        const target = e.draft
        if (target) {
          resetPlay()
          const open = registry.get(draft)
          if (open && registry.get(runNode) === null && target.replace === undefined)
            registry.set(draft, { ...open, text: "", thinking: undefined })
          else {
            const replaced = target.replace === undefined ? undefined : registry.get(log).nodes.get(target.replace)
            registry.set(draft, {
              parent: target.parent,
              input: target.input,
              text: "",
              ...(replaced && { prev: prose(replaced) }),
            })
          }
        }
        play.ended = false
      } else if (settling(e.phase) && registry.get(draft) && !registry.get(error)) {
        // a stage after the prose with a draft still open: a rewrite that failed before its first character, so its
        // first draft stands and shows again
        resetPlay()
        registry.set(draft, null)
      }
      if (settling(e.phase)) play.ended = true // the prose is complete: the queue plays out
      return
    }
    case "delta":
      if (e.part.type === "reasoning-delta") {
        const d = registry.get(draft)
        if (d && !d.thinking && !d.text) registry.update(draft, (cur) => (cur ? { ...cur, thinking: true } : cur))
      }
      if (e.part.type === "text-delta") enqueue(e.part.text)
      return
    case "change": {
      const amended = e.node !== undefined && registry.get(log).nodes.has(e.node.id)
      updateTimeline(e)
      const id = e.node?.id
      if (id !== undefined || !registry.get(draft)) {
        // Later record amendments can already be queued behind this node.
        landDraft(!amended)
        if (id !== undefined && registry.get(openStreams)) registry.set(runNode, id)
        if (!registry.get(openStreams)) {
          registry.set(stage, null)
          running(null)
        }
      }
      return
    }
    case "error": {
      resetPlay()
      const phase =
        e.phase ??
        registry.get(stage) ??
        (registry.get(latest)?.node.stages?.record?.status === "failed" ? "record" : undefined)
      const { kind: _, phase: __, ...failure } = e
      registry.set(error, {
        ...failure,
        ...(phase && { phase }),
        ...(registry.get(runNode) !== null && { node: registry.get(runNode)! }),
      })
      registry.set(stage, null)
      registry.set(runNode, null)
      running(null)
      withdraw()
      return
    }
  }
}

const clearDraft = (): void => {
  resetPlay()
  registry.set(draft, null)
  registry.set(lost, false)
}
const landDraft = (revision: boolean): void => {
  clearDraft()
  if (revision) registry.set(revising, null)
  registry.set(error, null)
}
const clearTurn = (): void => {
  held = []
  registry.set(stage, null)
  registry.set(runNode, null)
  registry.set(demanded, null)
}
/** A withdrawn draft leaves its revision in the composer. */
export const clear = (): void => {
  clearTurn()
  clearDraft()
}
/** The story was left or the server confirmed that its turn ended. */
export const settle = (revision = true): void => {
  clearTurn()
  landDraft(revision)
}
/** The ghost of a failed turn put away. */
export const dismiss = (): void => {
  registry.set(demanded, null)
  registry.set(draft, null)
  registry.set(error, null)
}

/** The turn did not become a node: its line and note go back into their boxes (unless the reader has typed since). */
export const withdraw = (): void => {
  const d = registry.get(draft)
  if (!d?.fresh || hasDraft(registry.get(composition))) return
  const b = boxesOf(d.input)
  registry.set(composition, d.composition ?? { ...b, noteOpen: !!b.note, invocations: d.invocations ?? [] })
}

// Revise: the bubble puts the turn's input in the composer, line and note in their boxes (what was there is stashed,
// back on cancel); Send makes a new turn beside it (turn.ts `act`), Keep a sibling with the prose kept (`keep`).
// Revising ends when the node lands (`settle`), so a failed send puts the input back under the same revision.
export const revise = (n: Node, field: "text" | "note"): void => {
  const previous = registry.get(revising)?.previous ?? registry.get(composition)
  registry.set(revising, {
    node: n.id,
    field,
    previous,
  })
  const b = boxesOf(n.input)
  registry.set(composition, { ...b, noteOpen: !!b.note || field === "note", invocations: n.invocations })
}
/** Revising given up: the line put back, the displaced draft restored. */
export const cancelRevise = (): void => {
  const r = registry.get(revising)
  if (!r) return
  registry.set(revising, null)
  registry.set(composition, r.previous)
}
