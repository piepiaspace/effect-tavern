import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The client's state as atoms, fed by the wire's events. The log tree lives in `log`, a replica of the server's
// (src/log.ts: the same code, fed by the snapshot and by `change` events; head is where the reader is, and the server
// keeps it). `draft` is the node being written: its prose grows by `delta`; a narrate stage says where it streams (the
// runtime's `DraftTarget`). A passage opens under the node it follows. A failed turn keeps its draft
// as a ghost under `error`.
import {
  isFreeChatCard,
  type CardView,
  type DepotRow,
  type StoryRow,
  type Persona,
  type CardRow as ShelfCard,
} from "@effect-tavern/runtime/src/library.ts"
export { FREE_CHAT_ID } from "@effect-tavern/runtime/src/library.ts"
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
import type { NameTable } from "@effect-tavern/provider/src/names.ts"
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
import { createMemo, createProjection, markRaw } from "solid-js"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { closable, type Closable } from "./back.ts"
import { compiledOf } from "./card-state.ts"
import { type Key, t } from "./i18n.ts"

export const stageNames: Record<Phase, Key> = {
  lookup: "settings.stageLookup",
  direct: "settings.stageDirect",
  narrate: "settings.stageNarrate",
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
/** Something runs on the story: its turn, its motifs, or the keeping of its window's handoff and notes. */
export const isRunning = (s: StoryRow): boolean =>
  s.busy !== null || s.preparing !== undefined || s.keeping !== undefined
const background = (kind: "preparing" | "keeping") =>
  Atom.make((get) => {
    const listing = get(stories)
    return listing?.stories.find((s) => s.id === listing.current)?.[kind]
  })
/** The open story's background work, by the node it stands on: motifs, and the window's handoff or the branch's notes. */
export const preparing = background("preparing")
export const keeping = background("keeping")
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
      // Immutable inputs (the compiler's state spec, the files' URL map) land whole: no read subscribes to every key.
      const [state, assets] = [next?.state, next?.assets]
      return { current: next && { ...next, state: state && markRaw(state), assets: assets && markRaw(assets) } }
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
/** The model-name table (GET /models/names), read through provider names.ts `identify`: a model id's name, owner, family. Empty `version` before read. */
export const nameTable = Atom.make<NameTable>({ version: "", names: {} }).pipe(Atom.keepAlive)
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
const boxesOf = (i: Input): { text: string; note: string } => ({ text: i.text, note: i.note ?? "" })
export const inputOf = (text: string, note: string): Input => ({
  text,
  ...(note && { note }),
})
export const stage = Atom.make<Phase | null>(null)
/** The prose is done and the turn settles (polish, record): the queue plays out. */
export const settling = (phase: Phase | null): boolean => phase === "polish" || phase === "record"
/** The node the turn in flight is on once it is on one (the last it landed, or the node a stage action is about): a
 *  stage running there is the run's to say, never the node's (a node stores outcomes only). */
export const runNode = Atom.make<Id | null>(null)
/** The post-prose stage running on `id` now (`polish` or `record`). */
export const isSettlingNode = Atom.selector<Id>(() => (working() && settling(stage()) ? runNode() : null))
export const editing = Atom.make<Id | null>(null) // the node whose prose is a textarea in place (Edit), until sent or cancelled
export const isEditing = Atom.selector<Id>(() => editing())
export type Revision = { node: Id; field: "text" | "note"; previous: DraftModel }
/** The player's own line back in the composer (Revise): which node and field, and the draft it displaced, restored on cancel. */
export const revising = Atom.make<Revision | null>(null)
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
/** A missing record is actionable only on the visible reader's head: a player's turn with no record stage written,
 *  on a card whose state a record moves (runtime scene.ts: no state, no record). */
const unsettledHead = Atom.make((get) => {
  if (get(page) !== "reader") return null
  const tree = get(log)
  const head = tree.head
  if (head === null) return null
  const node = tree.nodes.get(head)
  if (!node || node.stages?.record) return null
  const { text, note, invoke } = node.input
  if (!text && !note && !invoke?.length) return null
  const view = storyCard.current
  return view && !compiledOf(view.state).isEmpty ? head : null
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

/** Marks an optimistic checkout Log reference so persistent views wait for the server's authoritative state. */
const optimisticCheckouts = new WeakSet<L.Log<Node>>()
export const markOptimisticCheckout = (l: L.Log<Node>): void => {
  optimisticCheckouts.add(l)
}
export const isOptimisticCheckout = (l: L.Log<Node>): boolean => optimisticCheckouts.has(l)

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

// Playout: steady-rate backlog-paced buffer as one module-level queue.
// Deltas arrive in bursts (token groups, SSE coalescing); they append to a buffer and release in whole display units
// (Latin words, CJK graphemes with closing punctuation kept attached) at a smoothed rate targeting a ~0.4s cushion
// behind arrival. When the stream ends (or a post-prose event is waiting), the tail drains smoothly within ~0.3s.
// Idling resets the frame clock so waking after a pause never dumps a multi-frame burst.
// Playout pacing: nominal/floor speed (chars/s), cushion & end-drain (s), EMA K, frame dt bounds (s), backlog cap, blur-in settle (ms)
const segmenter = new Intl.Segmenter()
const [BASE_SPEED, MIN_SPEED_RATIO, BUFFER_TARGET, END_DRAIN] = [95, 0.4, 0.4, 0.3]
const [SMOOTH_K, FRAME_DT, MAX_DT, BACKLOG_CAP, REVEAL_SETTLE_MS] = [5, 1 / 60, 0.05, 400, 340]
const CLOSING_PUNCT = /^[.,!?;:)\]}"'，。！？；：、）】》」』”’…—~]+/
const LATIN_WORD = /^[A-Za-z0-9'_]+/
const WHITESPACE = /^[ \t]+|^\n+/

const nextUnitEnd = (buf: string, start: number): number => {
  const rest = buf.slice(start, start + 32)
  const ws = WHITESPACE.exec(rest)
  if (ws) return start + Math.min(ws[0].length, 4)
  const word = LATIN_WORD.exec(rest)
  let end = word
    ? start + Math.min(word[0].length, 24)
    : start + (segmenter.segment(rest)[Symbol.iterator]().next().value?.segment.length ?? 1)
  if (end < buf.length) {
    const punct = CLOSING_PUNCT.exec(buf.slice(end, end + 8))
    if (punct) end += Math.min(punct[0].length, 4)
  }
  return end
}

const play = {
  buf: "",
  head: 0,
  rate: 0,
  credit: 0,
  at: 0,
  lastEmitAt: undefined as number | undefined,
  frame: undefined as number | undefined,
  ended: true,
}
const queued = () => play.buf.length - play.head
const resetPlay = (ended = true) => {
  if (play.frame !== undefined) cancelAnimationFrame(play.frame)
  Object.assign(play, { buf: "", head: 0, rate: 0, credit: 0, at: 0, lastEmitAt: undefined, frame: undefined, ended })
}
/** Discard prose left from a stream that can no longer be resumed. */
export const discardQueuedProse = (): void => {
  held = []
  resetPlay()
}
let readerCovered = false
const hiddenPage = () => typeof document !== "undefined" && document.hidden
const suspended = () => hiddenPage() || readerCovered
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
const revealWaiting = (now = performance.now()): boolean =>
  play.lastEmitAt !== undefined && !suspended() && !reducedMotion() && now - play.lastEmitAt < REVEAL_SETTLE_MS
const needsRevealSettle = (e: Wire): boolean =>
  (e.kind === "stage" && settling(e.phase)) || (e.kind === "change" && e.node !== undefined)
/** Suspend 60fps playout while the reader is covered by a full-stage page (Timeline, Settings, etc.). */
export const setReaderCovered = (covered: boolean): void => {
  readerCovered = covered
  if (covered) flushHiddenProse()
}
const appendProse = (text: string) =>
  registry.update(draft, (d) => (d ? { ...d, text: d.text + text, thinking: undefined } : d))

const enqueue = (chunk: string) => {
  if (!registry.get(draft) || chunk.length === 0) return
  if (suspended()) {
    appendProse(chunk)
    return
  }
  play.buf += chunk
  play.frame ??= requestAnimationFrame(tick)
}
const tick = () => {
  play.frame = undefined
  drain()
  const pending = queued()
  if (pending === 0) {
    play.at = 0
    play.credit = 0
    if (held.length > 0) play.frame ??= requestAnimationFrame(tick)
    return
  }
  const now = performance.now()
  const waking = play.at === 0
  const dtSec = waking ? FRAME_DT : Math.min(Math.max((now - play.at) / 1000, 0), MAX_DT)
  const draining = play.ended || held.length > 0
  const target = draining
    ? Math.max(BASE_SPEED, pending / END_DRAIN)
    : Math.max(BASE_SPEED * MIN_SPEED_RATIO, pending / BUFFER_TARGET)
  if (play.rate === 0) play.rate = target
  else play.rate += (target - play.rate) * Math.min(1, dtSec * SMOOTH_K)

  play.credit += play.rate * dtSec
  if (waking && play.credit < 1) play.credit = 1

  const startHead = play.head
  while (play.head < play.buf.length && play.credit >= 1) {
    const end = nextUnitEnd(play.buf, play.head)
    play.credit -= end - play.head
    play.head = end
  }
  while (play.buf.length - play.head > BACKLOG_CAP) {
    play.head = nextUnitEnd(play.buf, play.head)
    play.credit = 0
  }

  play.at = now
  if (play.head > startHead) {
    const text = play.buf.slice(startHead, play.head)
    if (play.head >= play.buf.length) {
      play.buf = ""
      play.head = 0
    } else if (play.head >= 2048 && play.head * 2 >= play.buf.length) {
      play.buf = play.buf.slice(play.head)
      play.head = 0
    }
    play.lastEmitAt = now
    appendProse(text)
  }
  if (queued() > 0 || held.length > 0) play.frame ??= requestAnimationFrame(tick)
}

// An event that arrives while prose is still queued waits behind it, so the stage, the node and an
// error never overtake the prose on screen (a fast model ends narrate with a cushion still to play). Deltas flow while
// nothing waits; behind a waiting event they wait too, in order. Terminal settling/landing events also wait out the
// reveal settle window after the last emitted chunk so trailing `.prose-in` spans finish before switching to StaticBlock.
let held: Wire[] = []
let written: Id | null = null // the node the run in flight wrote pending, its draft streaming over it
const flows = (e: Wire) => e.kind === "delta"
export const apply = (e: Wire): void => {
  // An attach is a full snapshot of server state. Anything queued before the disconnect is stale, including
  // streamEnd and events held behind unplayed prose, so the snapshot must start a new playout immediately.
  if (e.kind === "attach") {
    held = []
    applyNow(e)
    return
  }
  if (suspended()) flushHiddenProse()
  if (held.length || (queued() > 0 && !flows(e)) || (needsRevealSettle(e) && revealWaiting())) {
    held.push(e)
    if (queued() === 0) play.frame ??= requestAnimationFrame(tick)
  } else {
    applyNow(e)
  }
}
const drain = () => {
  const now = performance.now()
  while (held.length && (queued() === 0 || flows(held[0])) && !(needsRevealSettle(held[0]) && revealWaiting(now)))
    applyNow(held.shift()!)
}
/** Flushes all queued prose and held terminal wire events immediately so callers see the committed log. */
export const flushPlayout = (): void => {
  if (queued() === 0 && !held.length && play.frame === undefined) return
  if (queued() > 0) appendProse(play.head === 0 ? play.buf : play.buf.slice(play.head))
  resetPlay(play.ended)
  drain()
}
/** Hidden or covered readers flush queued prose in one step without running the 60fps playout loop. */
export const flushHiddenProse = () => {
  if (!suspended()) return
  flushPlayout()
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
        // the run ended with a draft nothing landed (withdrawn before its node was written): the line back in its box
        if (registry.get(draft)) {
          withdraw()
          clearDraft()
        }
      }
      running(null)
      return
    case "plan": // the turn's plan, for those who explain it: the reader draws what lands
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
      written = e.node !== undefined && registry.get(log).nodes.get(e.node)?.proseStatus === "pending" ? e.node : null
      running(e.phase)
      if (e.phase === "narrate") play.ended = false
      return
    case "stage": {
      registry.set(stage, e.phase)
      running(e.phase)
      // A narrate names where its prose streams: the run's own draft (an act's line, its invocations) over the node it
      // wrote pending; a passage, its draft landed, starts a new draft under its parent. A narrate without a target
      // (session.ts prefill resume) and appends to the prose already written.
      if (e.phase === "narrate") {
        const target = e.draft
        if (target) {
          resetPlay()
          const open = registry.get(draft)
          const fresh = { parent: target.parent, input: target.input, text: "" }
          registry.set(draft, open ? { ...open, text: "", thinking: undefined } : fresh)
        }
        play.ended = false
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
      const id = e.node?.id
      const amended = id !== undefined && id !== written && registry.get(log).nodes.has(id) // its pending node lands new
      updateTimeline(e)
      written = e.node?.proseStatus === "pending" ? e.node.id : id === written ? null : written
      if (id !== undefined && registry.get(openStreams)) registry.set(runNode, id)
      // written before its first call: the draft streams on over it until it lands (App.tsx draws it in its place)
      if (id !== undefined && id === written) return
      if (id !== undefined || !registry.get(draft)) {
        // Later record amendments can already be queued behind this node.
        landDraft(!amended)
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
  written = null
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
