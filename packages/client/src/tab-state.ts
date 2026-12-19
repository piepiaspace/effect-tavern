// The tab strip's state (#123): each tab's address (a story or none, its card, its page stack, the reader's scroll), the
// tab that is active, and what that puts on the stage (`page`) and in the sidebar (`focus`, `layer`); with a home
// tab's line not yet sent. tabs.ts is the one writer of the list, pages.ts of the active tab's page.
import type { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"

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
  | { inspect: NodeId }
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
/** The card the sidebar's workspace layer is on (#117): the active tab's card, its story's card or one browsed from
 *  the shelf (its page shown, no story of it yet). One source for the workspace and the card view. */
export const focus = Atom.make((get) => activeOf(get(tabs)).card).pipe(Atom.keepAlive)
/** Which of the sidebar's two depths shows: the global shelf when the active tab has no card, or the card's workspace
 *  when it has one. Derived from `focus`, so the sidebar and the stage never drift apart. */
export const layer = Atom.make<"shelf" | "workspace">((get) => (get(focus) === null ? "shelf" : "workspace")).pipe(
  Atom.keepAlive,
)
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
