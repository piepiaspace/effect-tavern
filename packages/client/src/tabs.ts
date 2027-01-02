import type { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The tabs on the top strip (#123), Cherry Studio's model: views many, data one. A tab is an
// address (tab-state.ts `Tab`: a story or none, its card, its page stack, the reader's scroll); every tab reads the one
// Reading in the slots (reading.ts), so a switch swaps the page stack and the scroll and then activates the tab's
// story (the same story again is nothing). A tab with no story is a card's page (home under it) or home, and nothing
// else: under it the slots are empty and the listing names no story, so nothing typed or begun there lands in another
// tab's story. Two tabs on one story are two windows on it, never refused. This module is the one writer of the list;
// pages.ts says what a page is and writes the active tab's page and story through `edit`. "+" is always a home tab.
// Bounded at eight: a "+" on a full strip drops the oldest tab but the active one; × on the last tab leaves a home
// tab. The device remembers the list, which one is active and what a tab with nothing sent yet holds (its words, its
// chat's settings): a tab comes back on its story's
// reader, on its card's page, or on home (a home tab: no story, no card). A reload comes back on the tab that was
// active; a fresh start keeps the list on the strip and lands on a home tab (`home`, pages.ts `boot`). A story whose
// turn lands while no active tab is on it is unread until a tab of it is activated (in memory, from the listing's
// `busy`: nothing new on the server).
import { untrack } from "solid-js"
import { registry } from "./atom.ts"
import * as Atom from "./atom.ts"
import { reading } from "./reading.ts"
import { entryOf } from "./frontend/opens.ts"
import { kindOf, PAGE_TIER, tierOf } from "./stage-sync.ts"
import { type ChatDraft, emptyChatDraft, keepOnDevice } from "./prompt-draft.ts"
import { soon } from "./soon.ts"
import {
  activeOf,
  besideDraft,
  draftKeyOf,
  conversationOf,
  homeDrafts,
  isHome,
  type Page,
  setHomeDraft,
  type Tab,
  tabs,
  type Tabs,
} from "./tab-state.ts"
import { type ChatSettings, normalizeChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import { draftSettings, dropDraft, dropLine, setLine } from "./chat-lines.ts"
import { chatRows } from "./chat-rows.ts"
import { activate as activateChat, held } from "./chat-state.ts"
import { ensureExternalMcp } from "./external-mcp.ts"
import { card } from "./card-view.ts"
import { cards, stories } from "./library.ts"
import { log } from "./turn-state.ts"
import * as wire from "./wire.ts"

export const CAP = 8
const KEY = "tabs"
let next = 1 // tab-state.ts's first tab is 0
const now = () => registry.get(tabs)
/** The reader's scroll, as the reader (App.tsx) hands it: read when a tab is left, put back once the story has
 *  rendered on the way in. Nothing without a reader (tests, before it mounts). */
export const scroll = { get: (): number | undefined => undefined, set: (_top: number): void => {} }

/** The active tab, changed in place: its page stack, its story and card (pages.ts). */
export const edit = (patch: Partial<Omit<Tab, "id">>): void => {
  const s = now()
  const was = activeOf(s)
  const next = { ...was, ...patch }
  const talk = conversationOf(next)
  // into the chat space the way in reads the conversation itself (chat-pages.ts); in and out of the workshop it is here
  const moved = talk !== conversationOf(was) || (talk === "draft" && draftKeyOf(next) !== draftKeyOf(was))
  if (moved && (talk === null || patch.chat === undefined)) void activateChat(talk)
  registry.set(tabs, { ...s, list: s.list.map((t) => (t === was ? next : t)) })
  if (patch.story !== undefined) seen(patch.story)
  for (const chat of [patch.chat, patch.beside]) if (typeof chat === "number") seen(chat)
}

/** On the tab now active, once the switch before it is done: its story in the slots and its card in the view; a story
 *  tab on a page an empty story has not is where that story is entered (frontend/opens.ts), and the scroll it was left at comes back. The
 *  sidebar's depth (`layer`) derives directly from `focus` (the active tab's `card`). */
const show = async (id: number, current: () => boolean, signal: AbortSignal): Promise<void> => {
  const t = now().list.find((x) => x.id === id)
  if (!t) return
  seen(t.story)
  if (typeof t.chat === "number") seen(t.chat)
  const ownCard = t.story !== null && registry.get(stories)?.stories.find((s) => s.id === t.story)?.card === t.card
  const parallelCard = t.card !== null && !ownCard && (registry.get(card)?.id !== t.card || wire.onCardPage(t))
  await Promise.all([
    reading.activate(t.story, signal), // none: the slots empty, no story named
    activateChat(conversationOf(t), current, signal).catch(() => {}), // a conversation gone meanwhile is the listing's to drop
    parallelCard ? wire.fetchTabCard(t, current, signal) : Promise.resolve(),
    t.page === "settings" ? wire.fetchSettings(signal) : Promise.resolve(),
  ])
  if (!current()) return
  if (
    t.story !== null &&
    !registry.get(log).nodes.size &&
    (t.page === "reader" || t.page === "timeline" || t.page === "status" || typeof t.page === "object")
  )
    edit({ page: entryOf(), under: [] })
  else if (t.story !== null && t.page === "status" && registry.get(log).head === null)
    edit({ page: entryOf(), under: [] }) // back before its first turn, its branches kept: no turn to read the state of
  else if (typeof t.page === "object" && "inspect" in t.page && !registry.get(log).nodes.has(t.page.inspect))
    edit({ page: "reader", under: [] })
  else if (typeof t.page === "object" && "calls" in t.page && !registry.get(held)?.log.nodes.has(t.page.calls))
    edit(
      t.chat === null
        ? { page: "manuscript", under: t.under.filter((p) => p !== "manuscript") }
        : { page: "chat", under: [] },
    )
  const dest = activeOf(now())
  const needsCard =
    dest.card !== null &&
    (!parallelCard || dest.card !== t.card || (wire.onCardPage(dest) && !wire.onCardPage(t))) &&
    (registry.get(card)?.id !== dest.card || wire.onCardPage(dest))
  if (needsCard) await wire.fetchTabCard(dest, current, signal)
  if (!current()) return
  if (dest.page === "settings" && t.page !== "settings") await wire.fetchSettings(signal)
  else if (kindOf(dest.page) === "inspect") void ensureExternalMcp()
  if (!current()) return
  if (t.scroll !== undefined) scroll.set(t.scroll)
}
let last: Promise<void> = Promise.resolve()
let navigation = 0
let controller: AbortController | null = null
/** Pages and tab switches share this lane: a newer destination aborts the prior one and starts immediately, even A → B → A. */
export const navigate = (work: (current: () => boolean, signal: AbortSignal) => Promise<void>): Promise<void> => {
  controller?.abort()
  const ctl = new AbortController()
  controller = ctl
  const mine = ++navigation
  const id = now().active
  const current = () => navigation === mine && now().active === id && !ctl.signal.aborted
  const run = (async () => {
    try {
      if (current()) await work(current, ctl.signal)
    } catch (e) {
      if (!ctl.signal.aborted) throw e
    } finally {
      if (controller === ctl) controller = null
    }
  })()
  last = run.catch(() => {})
  return run
}
/** Whether no navigation has begun since this call: what waits on one (`reached`, pages.ts) asks it at the end. */
export const unmoved = (): (() => boolean) => {
  const mine = navigation
  return () => navigation === mine
}
/** `list` with `id` active: the tab left (when it is still on the strip) keeps its scroll; then the way in. */
const go = (list: readonly Tab[], id: number): Promise<void> => {
  const s = now()
  const top = scroll.get()
  registry.set(tabs, { list: list.map((t) => (t.id === s.active ? { ...t, scroll: top } : t)), active: id })
  return navigate((current, signal) => show(id, current, signal))
}
/** Another tab: its page stack, its scroll, its story. The active one again does nothing here (pages.ts `pick`). */
export const select = (id: number): Promise<void> => {
  const s = now()
  return id === s.active || !s.list.some((t) => t.id === id) ? last : go(s.list, id)
}
const homeTab = (): Tab => ({ id: next++, story: null, card: null, chat: null, page: "home", under: [] })
/** `fresh` at the end, made active; on a full strip the oldest tab but the active one goes. */
const append = (fresh: Tab): Promise<void> => {
  const s = now()
  let list = s.list
  if (list.length >= CAP) {
    const old = list.find((t) => t.id !== s.active)!
    list = list.filter((t) => t !== old)
    discard(old, list)
  }
  return go([...list, fresh], fresh.id)
}
/** A fresh Home or chat draft tab. Never a copy of the one before it. */
export const add = (page: "home" | "chat" = "home"): Promise<void> =>
  append(page === "chat" ? { ...homeTab(), page, chat: "draft" } : homeTab())
/** A tab of its own for an address, in one step: the first tab already there, at the bottom of its stack, else a new
 *  one that was never anywhere else. The tab the player is on stays as it is. */
const openTab = (there: (t: Tab) => boolean, address: Pick<Tab, "story" | "card" | "chat" | "page">): Promise<void> => {
  const { list } = now()
  const at = list.find(there)
  if (!at) return append({ ...homeTab(), ...address })
  return go(
    list.map((t) => (t === at ? { ...t, ...address, under: [] } : t)),
    at.id,
  )
}
export const openChatTab = (chat: StoryId): Promise<void> =>
  openTab((t) => t.chat === chat, { story: null, card: null, chat, page: "chat" })
export const openStoryTab = (story: StoryId): Promise<void> =>
  openTab((t) => t.story === story, {
    story,
    card: registry.get(stories)?.stories.find((s) => s.id === story)?.card ?? null,
    chat: null,
    page: "reader",
  })
/** Drafts belong to a tab, unsent replies to the conversation shared by its open tabs. */
const discard = (tab: Tab, kept: readonly Tab[]) => {
  dropDraft(tab.id)
  dropDraft(besideDraft(tab.id))
  for (const chat of [tab.chat, tab.beside])
    if (typeof chat === "number" && !kept.some((t) => t.chat === chat || t.beside === chat)) {
      dropLine(chat)
      seen(chat)
    }
}
/** ×: the tab gone; the active one hands over to its neighbour, the right one first. The last tab gives way to a home
 *  tab (nothing, when it is one on its home). */
export const remove = (id: number): Promise<void> => {
  const s = now()
  const i = s.list.findIndex((t) => t.id === id)
  if (i < 0) return last
  if (s.list.length === 1) {
    const only = s.list[0]
    if (isHome(only) && only.page === "home") return last
    discard(only, [])
    const fresh = homeTab()
    registry.set(tabs, { list: [fresh], active: fresh.id })
    return navigate((current, signal) => show(fresh.id, current, signal))
  }
  const list = s.list.filter((t) => t.id !== id)
  discard(s.list[i], list)
  if (id !== s.active) {
    registry.set(tabs, { ...s, list })
    return last
  }
  // the closed tab's scroll goes with it
  registry.set(tabs, { list, active: (s.list[i + 1] ?? s.list[i - 1]).id })
  return navigate((current, signal) => show(now().active, current, signal))
}
/** Deleted stories: a tab on one stays, on its card's page with no story and home under it. */
export const forget = (ids: readonly StoryId[]): void => {
  const s = now()
  registry.set(tabs, {
    ...s,
    list: s.list.map((t): Tab =>
      t.story !== null && ids.includes(t.story)
        ? { id: t.id, story: null, card: t.card, chat: null, page: "card", under: ["home"] }
        : t,
    ),
  })
}
/** A draft's first line opened its conversation (#352): the tab that sent it (`from`, tab-state.ts `draftKeyOf`) is on it
 *  now, wherever the strip stands, unless it left the draft meanwhile. True when it is what the stage shows. */
export const opened = (from: number, chat: StoryId): boolean => {
  const s = now()
  const at = s.list.find((t) =>
    from < 0 ? besideDraft(t.id) === from && t.beside === "draft" : t.id === from && t.chat === "draft",
  )
  if (!at) return false
  const draft = registry.get(homeDrafts)[from]
  if (draft) setLine(chat, draft)
  dropDraft(from)
  const next: Tab = { ...at, ...(from < 0 ? { beside: chat } : { chat }) }
  registry.set(tabs, { ...s, list: s.list.map((t) => (t === at ? next : t)) })
  return s.active === at.id && conversationOf(next) === chat
}
/** Deleted conversations: a tab on one stays in the chat space, on a fresh draft; one beside the workshop is let go. */
export const forgetChats = (ids: readonly StoryId[]): void => {
  if (!ids.length) return
  const s = now()
  for (const id of ids) {
    dropLine(id)
    seen(id)
  }
  for (const t of s.list) if (typeof t.chat === "number" && ids.includes(t.chat)) dropDraft(t.id)
  registry.set(tabs, {
    ...s,
    list: s.list.map((t): Tab =>
      typeof t.chat === "number" && ids.includes(t.chat)
        ? { id: t.id, story: null, card: null, chat: "draft", page: "chat", under: [] }
        : typeof t.beside === "number" && ids.includes(t.beside)
          ? { ...t, beside: undefined }
          : t,
    ),
  })
}

/** A card removed from the shelf, together with its `deletedStories`. A tab on its page or on one of its deleted
 *  stories returns to `settings` (when removed there), `workshop` (when removed from the workshop or manuscript), or
 *  `home`; another card's story tab that was browsing `card` returns to its own story's card. */
export const shed = (card: CardId, deletedStories: readonly StoryId[] = []): void => {
  const s = now()
  const rows = registry.get(stories)?.stories ?? []
  registry.set(tabs, {
    ...s,
    list: s.list.map((t): Tab => {
      const storyGone = t.story !== null && deletedStories.includes(t.story)
      if (t.card !== card && !storyGone) return t
      if (t.chat !== null) {
        const under = t.under.filter((p) => p !== "card" && p !== "manuscript")
        const page = t.page === "card" || t.page === "manuscript" ? under.pop() : t.page
        return { ...t, card: null, page: page && isPage(page) ? page : "chat", under }
      }
      if (t.story === null || storyGone) {
        const page: Page =
          t.page === "settings" ? "settings" : t.page === "workshop" || t.page === "manuscript" ? "workshop" : "home"
        return { id: t.id, story: null, card: null, chat: null, page, under: page === "home" ? [] : ["home"] }
      }
      const own = rows.find((x) => x.id === t.story)?.card ?? null
      return t.page === "card" || t.page === "manuscript"
        ? { ...t, card: own, page: "reader", under: [] }
        : { ...t, card: own, under: t.under.filter((p) => p !== "card" && p !== "manuscript") }
    }),
  })
}

// PAGE_TIER names every string page; "inspect" is its kind for the object page.
const isPage = (p: unknown): p is Page =>
  (typeof p === "string" && p !== "inspect" && p !== "calls" && Object.hasOwn(PAGE_TIER, p)) ||
  (typeof p === "object" &&
    p !== null &&
    (typeof (p as { inspect?: unknown }).inspect === "number" || typeof (p as { calls?: unknown }).calls === "number"))
const stackOf = (u: unknown, allowHome: boolean): Tab["under"] => {
  if (!Array.isArray(u)) return []
  const stack: Tab["under"] = u.filter((p) => {
    if (isPage(p)) return p !== "reader"
    return (
      p?.page === "prompt-tree" &&
      (p.story === null || typeof p.story === "number") &&
      (p.card === null || typeof p.card === "string")
    )
  })
  // A source opened from a story-less preview can have Home underneath it.
  return allowHome || stack.some((p) => typeof p === "object" && "story" in p && p.story === null)
    ? stack
    : stack.filter((p) => p !== "home")
}

interface Unsent {
  draft?: Partial<ChatDraft>
  settings?: unknown
}
interface SavedTab extends Unsent {
  story?: unknown
  card?: unknown
  chat?: unknown
  beside?: unknown
  page?: unknown
  under?: unknown
  /** What the workshop's own draft holds, with nothing sent in it yet. */
  aside?: Unsent
}
const unsentOf = (key: number): Unsent => {
  const [draft, settings] = [untrack(homeDrafts)[key], untrack(draftSettings)[key]]
  return { ...(draft && { draft }), ...(settings && { settings }) }
}
/** The workshop's own draft, kept while another conversation stands in its place too. */
const asideOf = (t: Tab): Pick<SavedTab, "aside"> => {
  const aside = unsentOf(besideDraft(t.id))
  return t.beside === "draft" || Object.keys(aside).length ? { aside } : {}
}
const putBack = (key: number, { draft, settings }: Unsent): void => {
  if (draft) setHomeDraft(key, { ...emptyChatDraft, ...draft })
  if (settings)
    registry.update(draftSettings, (m) => ({ ...m, [key]: normalizeChatSettings(settings as ChatSettings) }))
}
/** The list as the device hands it back: a story the listing does not name, or a story-less tab on a card the shelf
 *  does not have, is dropped; eight at most; the active one by index, the first when it was dropped. Each tab keeps
 *  its page and return stack (`page`, `under`), falling back to `reader`, `card` (over `home`) or `home` when absent.
 *  A tab in the free-chat space comes back on its conversation's reader when the listing still names it, on its draft
 *  when it had nothing sent, and is dropped otherwise. A home tab's or a draft's own words and settings come with it. */
export const restore = (
  raw: unknown,
  lib: { stories: readonly { id: StoryId; card: CardId }[] } | null,
  shelf: readonly { id: CardId }[],
  chats: readonly { id: StoryId }[] = [],
): Tabs | null => {
  let v: { tabs?: unknown; active?: unknown }
  try {
    v = JSON.parse(String(raw))
  } catch {
    return null
  }
  if (!v || !Array.isArray(v.tabs)) return null
  const list: Tab[] = []
  let active: number | undefined
  v.tabs.slice(0, CAP).forEach((x: SavedTab | null, i: number) => {
    if (!x) return
    const row = typeof x.story === "number" ? lib?.stories.find((s) => s.id === x.story) : undefined
    const id = next++
    const savedCard = shelf.find((c) => c.id === x.card)
    const conversation = typeof x.chat === "number" ? chats.find((c) => c.id === x.chat) : undefined
    if (conversation || x.chat === "draft") {
      const overlay = (p: unknown): p is Page =>
        isPage(p) &&
        (p === "settings" ||
          p === "workshop" ||
          (typeof p === "object" && "calls" in p && !!conversation) ||
          (!!savedCard && (p === "card" || p === "manuscript" || p === "prompt-tree")))
      const under = stackOf(x.under, false).filter(overlay)
      const page = overlay(x.page) ? x.page : (under.pop() ?? "chat")
      const card = page === "chat" ? null : (savedCard?.id ?? null)
      list.push({ id, story: null, card, chat: conversation?.id ?? "draft", page, under })
    } else if (x.chat != null) return
    else if (row) {
      const cardId = savedCard?.id ?? row.card
      const page: Page = isPage(x.page) && x.page !== "home" && x.page !== "chat" ? x.page : "reader"
      const under = stackOf(x.under, false)
      list.push({ id, story: row.id, card: cardId, chat: null, page, under })
    } else if (x.story === null && x.card === null) {
      // the two pages that need no card: the settings and the workshop's list
      const page: Page = x.page === "settings" || x.page === "workshop" ? x.page : "home"
      list.push({ id, story: null, card: null, chat: null, page, under: page === "home" ? [] : ["home"] })
    } else if (x.story === null && savedCard) {
      const page: Page =
        x.page === "workshop" || x.page === "manuscript" || x.page === "settings" || x.page === "prompt-tree"
          ? x.page
          : "card"
      const rawUnder = stackOf(x.under, true)
      const under: Tab["under"] = rawUnder[0] === "home" ? rawUnder : page === "card" ? ["home"] : ["home", "card"]
      list.push({ id, story: null, card: savedCard.id, chat: null, page, under })
    } else return
    const beside = x.beside === "draft" ? x.beside : chats.find((c) => c.id === x.beside)?.id
    if (beside !== undefined) list.push({ ...list.pop()!, beside })
    putBack(id, x)
    if (x.aside) putBack(besideDraft(id), x.aside)
    if (i === v.active) active = id
  })
  return list.length ? { list, active: active ?? list[0].id } : null
}
/** The remembered list, when there is one the device still holds and the library still names. */
export const remembered = (): Tabs | null => {
  try {
    return restore(localStorage.getItem(KEY), registry.get(stories), registry.get(cards), registry.get(chatRows))
  } catch {
    return null // no storage: one tab, as boot lands
  }
}
/** A list restored at boot: in place, and on its active tab (boot activates its story first). */
export const load = (s: Tabs): Promise<void> => {
  registry.set(tabs, s)
  return navigate((current, signal) => show(s.active, current, signal))
}
/** A fresh start: the remembered tabs (if any) stay on the strip, and a home tab is active: the one among them, else
 *  a new one at the end (on a full strip the oldest goes). Nothing is read for the tabs left behind until one of them
 *  is picked; boot has emptied the slots. */
export const home = (kept: Tabs | null): Promise<void> => {
  let list = kept?.list ?? []
  let at = list.find((t) => isHome(t))
  if (at) {
    list = list.map((t) => (t.id === at!.id ? { ...t, page: "home", under: [] } : t))
  } else {
    at = homeTab()
    list = [...list.slice(Math.max(0, list.length - CAP + 1)), at]
  }
  return load({ list, active: at.id })
}
const save = (): void => {
  const s = untrack(tabs)
  const list = s.list.map((t) => ({
    story: t.story,
    card: t.card,
    ...(t.chat !== null && { chat: t.chat }),
    ...(t.beside !== undefined && { beside: t.beside }),
    page: t.page,
    ...(t.under.length ? { under: t.under } : {}),
    ...unsentOf(t.id),
    ...asideOf(t),
  }))
  keepOnDevice(KEY, JSON.stringify({ tabs: list, active: s.list.findIndex((t) => t.id === s.active) }))
}
registry.subscribe(tabs, save)
const saveSoon = soon(save)
registry.subscribe(homeDrafts, saveSoon)
registry.subscribe(draftSettings, saveSoon)

// The reveal: a page or tab moving onto a page that draws the card (or the log) makes up what asset writes left owed
// while it was covered (stage-sync.ts), once the navigation that moved it, queued in the same tick, has done its own
// reads; those settle what they cover, so nothing is read twice.
let shown = activeOf(now())
registry.subscribe(tabs, (s) => {
  const t = activeOf(s)
  if (t.id === shown.id && kindOf(t.page) === kindOf(shown.page)) return
  shown = t
  if (tierOf(t.page) > 0) queueMicrotask(() => void last.then(wire.stage.reveal, wire.stage.reveal))
})

// The unread marks: a story whose `busy` went from a phase to none in the listing while the active tab was not on it.
// Written by the listing's subscriber against the listing before it; the active tab's story is never marked, and a
// tab of a marked story made active (`show`, or the story entered in the active tab through `edit`) clears it.
export const unread = Atom.make<ReadonlySet<StoryId>>(new Set<StoryId>()).pipe(Atom.keepAlive)
const seen = (story: StoryId | null): void => {
  const m = registry.get(unread)
  if (story === null || !m.has(story)) return
  const next = new Set(m)
  next.delete(story)
  registry.set(unread, next)
}
let running = new Set<StoryId>()
registry.subscribe(stories, (lib) => {
  const now = new Set(lib?.stories.flatMap((s) => (s.busy === null ? [] : [s.id])))
  const on = activeOf(untrack(tabs)).story // read in place: a registry get would flush inside this effect's flush
  const done = [...running].filter((id) => !now.has(id) && id !== on)
  running = now
  if (done.length) registry.set(unread, new Set([...untrack(unread), ...done]))
})
// the same for the free chats (#352): one id space with the stories (one table), so one set of marks
let chatting = new Set<StoryId>()
registry.subscribe(chatRows, (rows) => {
  const now = new Set(rows.flatMap((r) => (r.busy ? [r.id] : [])))
  const on = conversationOf(activeOf(untrack(tabs)))
  const done = rows.filter((r) => chatting.has(r.id) && !r.busy && r.id !== on).map((r) => r.id)
  chatting = now
  if (done.length) registry.set(unread, new Set([...untrack(unread), ...done]))
})
