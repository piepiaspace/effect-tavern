import type { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The page over the reader: owns the active tab's page stack (tabs.ts, #123). Open pushes the covered page so close
// returns there (or to the reader/home at the bottom); each page's load list runs on open. Also owns landing,
// card/story navigation (`browse`, `showCard`, `toReader`), return-focus restoration, and the App's Escape rule.
import * as Atom from "./atom.ts"
import { closable } from "./back.ts"
import "./reading-line.ts" // the reader's inline editor registers its closer ahead of the page stack's (below)
import { host } from "./host.ts"
import { latestOf } from "./stories.ts"
import { draftOf, dropDraft } from "./play-choices.ts"
import { reading } from "./reading.ts"
import { entryOf } from "./frontend/opens.ts"
import { kindOf, type PageKind as Kind } from "./stage-sync.ts"
import { activeOf, focusCard, page, type Page, type Tab, tabs } from "./tab-state.ts"
import { card } from "./card-view.ts"
import { cards, stories } from "./library.ts"
import { error, log } from "./turn-state.ts"
import { registry } from "./atom.ts"
import { acceptListing } from "./story-wire.ts"
import { fetchChats } from "./chat-rows.ts"
import { restoreDrafts } from "./draft-store.ts"
import { ensureExternalMcp } from "./external-mcp.ts"
import { beginBoot, ensureBootSlices } from "./boot-slices.ts"
import { edit, forget, home, load, navigate, peekSavedLanding, remembered, select, shed, unmoved } from "./tabs.ts"
import { turn } from "./turn.ts"
import * as wire from "./wire.ts"
import { ensureAppearance, reuseAppearance } from "./theme-wire.ts"
import type { Listing } from "./wire.ts"

const deferredSlices = ["locals", "personas", "packs", "agents", "providers", "hats", "names"] as const
/** What each page reads when it opens. */
const loads: Partial<Record<Kind, () => unknown>> = {
  settings: () => Promise.all([wire.fetchSettings(), reuseAppearance(), ensureBootSlices("personas")]),
  inspect: () => Promise.all([ensureExternalMcp(), ensureBootSlices("packs")]),
  workshop: () => Promise.all([wire.fetchCards(), ensureBootSlices("locals")]),
  manuscript: () => ensureBootSlices(...deferredSlices),
  card: () => ensureBootSlices(...deferredSlices),
  "prompt-tree": () => ensureBootSlices("packs", "agents", "providers", "hats", "names"),
  chat: () => ensureBootSlices("personas", "packs", "agents", "providers", "hats", "names"),
  calls: () => ensureBootSlices("personas", "packs", "agents", "providers", "hats", "names"),
}
const tab = () => activeOf(registry.get(tabs))
export const pageCode = {
  preload: async (_page: Page, _withChat?: boolean): Promise<void> => {},
  ready: async (): Promise<void> => {},
}
/** `go`, waited for until the page it leads to can be drawn; false if another navigation superseded it. */
export const reached = async (go: () => unknown): Promise<boolean> => {
  const going = go()
  const mine = unmoved()
  const pre = pageCode.ready()
  await Promise.all([going, pre])
  await pageCode.ready()
  return mine()
}

export const CARD_TABS = ["opening", "gallery"] as const
export type CardTab = (typeof CARD_TABS)[number]
let pendingCardTab: { card: CardId | "*"; tab: CardTab } | null = null
export const cardTabReq = Atom.make(0).pipe(Atom.keepAlive)
export const peekCardTab = () => pendingCardTab
export const clearCardTab = (cardId?: string): void => {
  if (pendingCardTab && (cardId === undefined || pendingCardTab.card === "*" || pendingCardTab.card === cardId))
    pendingCardTab = null
}
export const requestCardTab = (next: CardTab, cardId?: CardId | null): void => {
  pendingCardTab = { card: cardId ?? registry.get(focusCard) ?? registry.get(card)?.id ?? "*", tab: next }
  registry.update(cardTabReq, (n) => n + 1)
}
export const openCard = (): void => (requestCardTab("opening"), open("card"))
export const openGallery = (): void => (requestCardTab("gallery"), open("card"))

const returnFocus = new Map<number, (HTMLElement | null)[]>()
const canFocus = (el: HTMLElement | null): el is HTMLElement =>
  !!el && el.isConnected && !el.closest("[inert]") && !el.hasAttribute("disabled")
const captureReturnFocus = (tabId: number): void => {
  if (typeof document === "undefined" || typeof HTMLElement === "undefined") return
  const stack = returnFocus.get(tabId) ?? []
  const el = document.activeElement
  stack.push(el instanceof HTMLElement && el !== document.body ? el : null)
  if (stack.length > 16) stack.shift()
  returnFocus.set(tabId, stack)
}
const restoreReturnFocus = (saved: HTMLElement | null): void => {
  if (typeof document === "undefined") return
  const run = () => {
    if (canFocus(saved)) return saved.focus({ preventScroll: tab().page === "chat" })
    if (tab().page !== "reader" || typeof window === "undefined") return
    if (window.matchMedia?.("(hover: none), (pointer: coarse)").matches) return
    const input = document.querySelector<HTMLElement>(".composer textarea:not(.note)")
    if (canFocus(input)) input.focus()
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => queueMicrotask(run))
  else queueMicrotask(run)
}

/** A page over the current one. The same page again (the Inspect page walking to another node, or the settings moved
 *  to another section) replaces it: no return point, no reload. The reader is under every page, never over one:
 *  opening it drops whatever covered it (Begin on an empty story the player had browsed Settings from). */
export const open = (p: Page): void => {
  if (p === "reader") return toReader()
  const { page: at, under } = tab()
  if (kindOf(at) === kindOf(p)) return edit({ page: p })
  captureReturnFocus(tab().id)
  edit({ page: p, under: at === "reader" || at === "chat" ? under : [...under, at] })
  void loads[kindOf(p)]?.()
}
/** A source link back into the page the preview covers reuses that entry in the tab's history: the two trade places. */
export const openSource = (p: "manuscript" | "settings" | "timeline" | { inspect: NodeId }): void => {
  const { page, under } = tab()
  const previous = under.at(-1)
  const same =
    previous === p ||
    (typeof p === "object" && typeof previous === "object" && "inspect" in previous && previous.inspect === p.inspect)
  if (page === "prompt-tree" && same) trade()
  else open(p)
}
/** To the page directly under this one, this one put under it: a preview and the editor it covers lead to each other,
 *  so a step between the two returns to the page already there and keeps the one left, never a second copy of either.
 *  A preview over another story or card (`PromptReturn`) is closed back to: the page over it was on that other
 *  address, which a plain entry does not hold. */
export const trade = (): void => {
  const { page: at, under } = tab()
  const to = under.at(-1)
  if (to === undefined || to === "home" || (typeof to === "object" && "story" in to)) return close()
  edit({ page: to, under: [...under.slice(0, -1), at] })
}
/** Back to the page this one covered, the reader when none. Back onto home resets the active tab to home and the
 *  sidebar to the shelf (`toHome`). */
export const close = (): void => {
  const stack = returnFocus.get(tab().id)
  const saved = stack?.pop() ?? null
  if (stack && !stack.length) returnFocus.delete(tab().id)
  try {
    const { under } = tab()
    if (!under.length) return toReader()
    const to = under.at(-1)!
    if (typeof to === "object" && "story" in to) {
      const story = registry.get(stories)?.stories.some((row) => row.id === to.story) ? to.story : null
      edit({ page: to.page, card: to.card, story, under: under.slice(0, -1) })
      void navigate(restoreReading)
      return
    }
    if (to === "home") return void toHome()
    const rest = under.slice(0, -1)
    // no card's page: one opened over it is let go for the tab's own, unless a page further down still stands on it
    const own = registry.get(stories)?.stories.find((s) => s.id === tab().story)?.card ?? null
    const plain = to === "settings" || to === "workshop" || (typeof to === "object" && "calls" in to)
    const letGo = plain && tab().card !== own && !rest.includes("card") && !rest.includes("manuscript")
    edit({ page: to, under: rest, ...(letGo && { card: own }) })
    if (letGo && own !== null) void navigate(restoreReading)
  } finally {
    restoreReturnFocus(saved)
  }
}
/** Where a page's Back goes from this tab: the page under it, else the bottom the tab stands on. Every page has one
 *  (page-back.tsx draws it): with no story and no conversation to go back to, the bottom is home. */
export const backOf = (t: Tab): "page" | "story" | "chat" | "home" => {
  const to = t.under.at(-1)
  if (to !== undefined) return to === "home" ? "home" : "page"
  return t.chat !== null ? "chat" : t.story !== null ? "story" : "home"
}
/** How many `close`s take this tab to the bottom of its stack (the reader, the conversation, or home): what the
 *  system's back holds history entries for (back.ts). Every page under counts, down to the first home; with none under,
 *  one more close reaches the bottom the tab stands on (`backOf`). */
export const stepsOf = (t: Pick<Tab, "page" | "under">): number =>
  t.page === "reader" || t.page === "home" || t.page === "chat" ? 0 : t.under.length - t.under.lastIndexOf("home")
/** The open story's row, when the listing names one. */
const current = () => {
  const lib = registry.get(stories)
  return lib?.stories.find((s) => s.id === lib.current)
}
/** On the story as if just opened, in the active tab: its reader, or its card's page while it has an opening to pick
 *  (frontend/opens.ts); nothing to go back to. The sidebar follows `focus` onto the card's
 *  workspace. No story at all (an empty library) is the first card's page over home. */
const arrive = async (valid: () => boolean): Promise<void> => {
  const cur = current()
  if (!cur && !registry.get(cards).length) await wire.fetchCards()
  if (!valid()) return
  const id = cur?.card ?? registry.get(cards)[0]?.id ?? null
  const at: Page = cur ? entryOf() : id === null ? "home" : "card"
  edit({ story: cur?.id ?? null, card: id, chat: null, page: at, under: cur || id === null ? [] : ["home"] })
  if (at === "card") await wire.fetchTabCard(tab(), valid)
}
/** Back to the reader from any page: what covered it is dropped, and the card view is the tab's story's again (a card
 *  browsed from the shelf had replaced it), as is the sidebar's workspace. A tab with no story has no reader, nor has
 *  one whose story is gone from the library: what it goes back to is home. */
export const toReader = (): void => {
  returnFocus.delete(tab().id)
  const t = tab()
  if (t.chat !== null) return edit({ page: "chat", under: [], card: null }) // a card opened over the conversation let go
  const cur = registry.get(stories)?.stories.find((s) => s.id === t.story) // the tab can change before its reads finish
  if (!cur) return void toHome()
  // its view was the card's default's (showCard), or the card was written under it (the workshop's manuscript)
  const browsed = (p: Tab["under"][number]) => p === "card" || p === "manuscript"
  const fromCard = browsed(t.page) || t.under.some(browsed)
  edit({ page: "reader", under: [], card: cur.card })
  void ensureBootSlices("locals", "personas", "agents")
  void navigate(async (valid) => {
    await reading.activate(t.story)
    if (valid() && (fromCard || registry.get(card)?.id !== cur.card)) await wire.fetchCard(valid)
  })
}
/** The tab on a card by id, `page` over whatever it was on: the tab keeps its story (Escape takes it back), the
 *  sidebar's workspace follows the card, and the card's view is read by id when it is not the one held (or `reread`
 *  says the held one will not do). */
const onCard = (
  id: CardId,
  page: "card" | "manuscript",
  reread: () => boolean,
  workshop?: Omit<WorkshopTarget, "id">,
): Promise<void> => {
  if (tab().card !== id) edit({ card: id })
  const target = tab()
  return navigate(async (valid) => {
    await reading.activate(target.story)
    if (valid() && (registry.get(card)?.id !== id || reread()))
      await wire.fetchTabCard({ ...target, page: "card" }, valid)
    if (valid() && tab() === target) {
      if (workshop) aimWorkshop({ id, ...workshop })
      open(page)
    }
  })
}
/** A card's page, by id: the open story's card as the view holds it, another read by id (no story of it needed).
 *  Where "新建故事" goes: no story is made until Begin (#116). From a home tab the card page is pushed
 *  over home: its Back returns there, and the tab is a home tab again. Over a story in progress the view is by id
 *  too: Begin's new story starts on the card's defaults and what is drafted over them (play-choices.ts). Over the tab's own empty story, which Begin
 *  opens, it is that story's (wire.ts `cardAlone`). */
export const showCard = (id: CardId): Promise<void> => onCard(id, "card", () => true)
/** A card open in the workshop (workshop.tsx), by id: its manuscript over whatever the tab was on, so its Back
 *  returns there (the workshop's list, a story, the card's page). */
export const editCard = (id: CardId, tab: WorkshopTab = "card", at: WorkshopFocus = {}): Promise<void> =>
  onCard(id, "manuscript", () => false, { ...at, tab })

export const WORKSHOP_TABS = ["card", "prompts", "products"] as const
export type WorkshopTab = (typeof WORKSHOP_TABS)[number]
type DraftUndo = { id: string; summary: string }
/** What the tab opens on: one of its items, focused, or a draft just applied, which can be undone. */
type WorkshopFocus = { itemId?: string; draft?: DraftUndo }
type WorkshopTarget = WorkshopFocus & { id: CardId; tab: WorkshopTab }
let workshopTarget: WorkshopTarget | undefined
/** Counts the ways into the workshop that name a card: a draft opened onto the card already on the desk is read too. */
export const workshopVisits = Atom.make(0).pipe(Atom.keepAlive)
const aimWorkshop = (target: WorkshopTarget): void => {
  workshopTarget = target
  registry.update(workshopVisits, (n) => n + 1)
}
export const takeWorkshopTarget = (id: CardId): WorkshopTarget => {
  const target = workshopTarget
  workshopTarget = undefined
  return target?.id === id ? target : { id, tab: "card" }
}

/** A preview can show a sample or another card. Its editor opens on that card; Back restores the preview's tab. */
export const openPreviewEditor = (id: CardId, workshopTab: WorkshopTab = "card", itemId?: string): Promise<void> => {
  const origin = tab()
  if (origin.card === id) {
    workshopTarget = { id, tab: workshopTab, itemId }
    openSource("manuscript")
    return Promise.resolve()
  }
  return navigate(async (valid) => {
    const current = () => valid() && tab() === origin
    await wire.fetchCardOf(id, current)
    if (current()) {
      workshopTarget = { id, tab: workshopTab, itemId }
      edit({
        card: id,
        page: "manuscript",
        under: [...origin.under, { page: "prompt-tree", story: origin.story, card: origin.card }],
      })
    }
  })
}
/** The workshop's New: a blank card on the shelf under `title`, open as a manuscript at once. A card from its first
 *  moment: nothing is kept anywhere but the shelf. */
export const newCard = async (title: string): Promise<void> => editCard((await wire.newCard(title)).id)
/** A tab clicked: another one is switched to; the active one again is nothing (each page has its own Back). */
export const pick = (id: number): void => {
  if (id !== tab().id) void select(id)
}
/** Back to home and the shelf in the active tab: the story (if any) leaves the slots with its composer recorded,
 *  and the card is let go (`layer` derives `"shelf"` from `focus === null`). */
export const toHome = async (): Promise<void> => {
  returnFocus.delete(tab().id)
  edit({ story: null, card: null, chat: null, page: "home", under: [], scroll: undefined })
  await navigate(() => reading.activate(null))
}
/** A card picked on the shelf: its workspace, and the stage on its latest story (the open one when it is this card's,
 *  else the newest), or on its page when it has none. */
export const browse = async (id: CardId): Promise<void> => {
  const lib = registry.get(stories)
  const mine = lib?.stories.filter((s) => s.card === id) ?? []
  if (!mine.length) return showCard(id)
  if (tab().story !== null && mine.some((s) => s.id === tab().story)) return toReader()
  await openStory(latestOf(mine)!.id)
}
/** This load is the browser's reload of the page (⌘R, Vite's full reload), not a fresh open of it (a new window or
 *  tab, the address typed): the navigation entry says which. In the app, a load that replaced a page whose process
 *  the system ended is one too (host.ts `recovered`): the app loads its address afresh then, which the entry reads
 *  as a plain navigation, and the player is to find themselves where they were. */
const reloaded = (): boolean => {
  if (host()?.recovered) return true
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined
    return nav?.type === "reload"
  } catch {
    return false // no Performance API (tests): a fresh start
  }
}
/** First load: route-critical snapshots, then the tab it lands on with its page code overlapped: the App mounts on a
 *  page it can draw at once (main.tsx), while secondary lists hydrate in the background (`hydrateDeferred`). */
export const boot = async (): Promise<void> => {
  beginBoot()
  const isReload = reloaded()
  const predicted = isReload ? peekSavedLanding() : null
  if (predicted) void pageCode.preload(predicted.page, predicted.hasChat)
  const needsSidebar = !!predicted && predicted.page !== "settings" && (predicted.hasStory || predicted.hasCard)
  await Promise.all([
    wire.fetchStories(),
    wire.fetchCards(),
    fetchChats().catch(() => {}), // the chat space lists none until a read succeeds
    ...(needsSidebar ? [wire.fetchLocals(), wire.fetchPersonas()] : []),
  ])
  restoreDrafts()
  const kept = remembered()
  const resumed = kept && isReload ? kept : null
  await reached(() => (resumed ? load(resumed) : home(kept)))
}
/** Loads deferred secondary slices after first paint, reusing any already fetched or in flight. */
export const hydrateDeferred = (): Promise<void> =>
  Promise.allSettled([ensureBootSlices(...deferredSlices), ensureAppearance()]).then(() => {})
/** On the story a listing names, as just opened (reading.ts: the old story out of the slots, this one in). */
export const land = (listing: Listing): Promise<void> =>
  navigate(async (valid) => {
    acceptListing(listing)
    await reading.activate(listing.current)
    if (valid()) await arrive(valid)
  })
/** A delete answered: nothing lands. A tab on a deleted story stays, on its card's page with no story (home under
 *  it); when that is the active tab, the slots empty under it. Every other tab, the active one included, stays where
 *  it is. */
export const onDelete = async (listing: Listing, deleted: readonly StoryId[]): Promise<void> => {
  const was = tab().story
  reading.drop(deleted) // no record of a dead story; its id named again is read afresh
  forget(deleted)
  registry.set(stories, { ...listing, current: tab().story }) // the server's pick is not the tab's
  if (was !== null && deleted.includes(was)) await navigate(() => reading.activate(null))
}
export const openStory = (id: StoryId): Promise<void> => {
  void ensureBootSlices("locals", "personas", "agents")
  return navigate(async (valid) => {
    await reading.activate(id) // its own PUT answers the listing
    if (valid()) await arrive(valid)
  })
}
/** Bring the reading slots back in line with the current tab after a source jump or its cancellation. */
const restoreReading = async (valid: () => boolean): Promise<void> => {
  const dest = tab()
  await reading.activate(dest.story)
  if (valid() && (registry.get(card)?.id !== dest.card || wire.onCardPage(dest))) await wire.fetchTabCard(dest, valid)
}

/** Open a story source over its preview, retaining the original tab's story and card in the return stack. */
export const openStoryPage = async (id: StoryId, page: "timeline" | { inspect: NodeId }): Promise<void> => {
  const origin = tab()
  if (origin.story === id) return openSource(page)
  await navigate(async (valid) => {
    await reading.activate(id)
    if (!valid()) return
    const dest = current()
    if (tab() !== origin || dest?.id !== id) return restoreReading(valid)
    const nextPage = typeof page === "object" && !registry.get(log).nodes.has(page.inspect) ? "timeline" : page
    edit({
      story: id,
      card: dest.card,
      chat: null,
      page: nextPage,
      under: [...origin.under, { page: "prompt-tree", story: origin.story, card: origin.card }],
    })
    void loads[kindOf(nextPage)]?.()
  })
}
/** A new story of `card`, on the choices drafted for it, in the slots and the active tab, the page left as it is:
 *  `begin` moves it once. Null when the player left meanwhile: the caller must not greet the story they are on now. */
const newStory = async (card: CardId): Promise<StoryId | null> => {
  const made: { id: StoryId | null } = { id: null }
  await navigate(async (valid) => {
    const listing = await wire.newStory(card, draftOf(card))
    dropDraft(card)
    if (!valid()) {
      await wire.fetchStories()
      return
    }
    acceptListing(listing)
    await reading.activate(listing.current)
    if (!valid()) return
    edit({ story: listing.current, card, chat: null, under: [] })
    made.id = listing.current
  })
  return made.id
}
/** The opening sent to `story`: true once its node is on the timeline, false when another story took the slots.
 *  Rejects when the turn failed. A lost stream ends in one of these too (turn.ts `reconnect`). Not awaited inside
 *  `navigate`: the player can go elsewhere meanwhile. */
const opened = async (story: StoryId): Promise<boolean> => {
  const { promise, resolve, reject } = Promise.withResolvers<boolean>()
  const look = () => {
    const failed = registry.get(error)
    if (registry.get(stories)?.current !== story) resolve(false)
    else if (registry.get(log).nodes.size) resolve(true)
    else if (failed) reject(new Error(failed.message, { cause: failed }))
  }
  const offs = [registry.subscribe(stories, look), registry.subscribe(log, look), registry.subscribe(error, look)]
  look()
  try {
    return await promise
  } finally {
    for (const off of offs) off()
  }
}
/** Begin on the card's page, one move: the story (`empty`, the open one of this card with nothing in it, else a new
 *  one), its opening, and the reader once the opening is there (at once on a card with none). Until then the card's
 *  page stays; a failure rejects and leaves the player on it, on the story made, so another try makes no second one.
 *  A player who went elsewhere meanwhile stays there. */
export const begin = async (cardId: CardId, opening: number, empty: StoryId | null): Promise<void> => {
  const origin = tab()
  const story = empty ?? (await newStory(cardId))
  if (story === null) return
  await wire.settleAssetWrites("story") // the opening is told in the names the story has: a persona just picked is one
  turn.greet(opening)
  if (registry.get(card)?.greetings.length && !(await opened(story))) return
  const now = tab()
  if (now.id !== origin.id || now.story !== story || now.page !== "card" || now.card !== cardId) return
  if (empty === null) edit({ page: "reader", under: [] }) // its card's view came with the story
  else toReader() // the story's view again, its plan at the opening
}
/** A card off the shelf, together with its stories and any tabs that were on it. */
export const removeCard = async (id: CardId, beforeShed?: () => void): Promise<void> => {
  const deleted = (registry.get(stories)?.stories ?? []).filter((s) => s.card === id).map((s) => s.id)
  await wire.removeCard(id)
  dropDraft(id)
  beforeShed?.()
  if (deleted.length) reading.drop(deleted)
  shed(id, deleted)
  const now = tab().story
  registry.update(stories, (s) => (s ? { ...s, current: now } : s))
  // a story's tab that was browsing it is on its own card again: no other card's view changed with it
  await navigate(restoreReading)
}
export const deleteStory = async (id: StoryId): Promise<void> => onDelete(await wire.deleteStory(id), [id])
export const deleteStories = async (ids: readonly StoryId[]): Promise<void> =>
  onDelete(await wire.deleteStories(ids), ids)

let closeGuard: { page: Kind; may: () => Promise<boolean> } | null = null
/** What a mounted page is asked before it is left: true once it can be, false to stay (the workshop's save refused). */
export const guardClose = (forPage: Kind, may: () => Promise<boolean>): (() => void) => {
  const entry = (closeGuard = { page: forPage, may })
  return () => closeGuard === entry && (closeGuard = null)
}
/** Whether the page on top can be left: at once, or once its guard says so. */
export const mayLeave = (): true | Promise<boolean> =>
  closeGuard?.page === kindOf(tab().page) ? closeGuard.may() : true
export const leaveWithGuard = (go: () => void): void => {
  const may = mayLeave()
  if (may === true) go()
  else void may.then((yes) => yes && go())
}

/** What an Escape does over a page: prevented or covered -> null; in an input -> blur; else close. */
export const escaping = (
  e: { defaultPrevented: boolean; target: EventTarget | null },
  covered: boolean,
): "close" | "blur" | null => {
  if (e.defaultPrevented || covered) return null
  const el = e.target as HTMLElement | null
  return el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.isContentEditable ? "blur" : "close"
}
/** The App's one keydown listener: Escape over any page but the bottoms of a stack (the reader, home). */
export const onKey = (e: KeyboardEvent): void => {
  const at = registry.get(page)
  if (e.key !== "Escape" || at === "reader" || at === "home" || at === "chat") return
  const what = escaping(e, !!document.querySelector(":popover-open:not([data-slot=toast-region]), dialog[open]"))
  if (what === "blur") (e.target as HTMLElement).blur()
  else if (what === "close") {
    e.preventDefault()
    leave()
  }
}
/** One step out of the page on top, for Escape and the system's back alike: the mounted page's guard when it has one
 *  (the workshop saves first), else `close`. */
const leave = (): void => {
  const at = registry.get(page)
  if (at === "reader" || at === "home" || at === "chat") return
  leaveWithGuard(close)
}
const offPages = closable({ steps: () => stepsOf(activeOf(tabs())), close: leave })
import.meta.hot?.dispose(offPages) // a hot reload registers the new module's own
