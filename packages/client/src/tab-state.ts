// The tab strip's state (#123): each tab's address (a story or none, its card, the free chat it is on, its page stack,
// the reader's scroll), the tab that is active, and what that puts on the stage (`page`) and in the sidebar (`focus`:
// the shelf, one card's workspace, or the free-chat space, #352); with a home tab's line not yet sent. tabs.ts is the
// one writer of the list, pages.ts and chat-pages.ts of the active tab's page.
import type { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { type ChatDraft, emptyChatDraft, isEmptyDraft } from "./prompt-draft.ts"

/** The page over the reader: none, the card page, the Timeline, the settings, the Writing page (writing.tsx) or the
 *  Inspect page on one node. The reader stays mounted under it, so a turn in flight keeps streaming. "home" is no page
 *  over a story: the bottom of a home tab's stack (`isHome`), where a fresh start and "+" land (pages.ts, tabs.ts).
 *  "settings" is an install-wide layer over the canvas (App.tsx, settings.css), with its own three-column skeleton and
 *  a Back strip in `.shell-top`, returning to the page that opened it. "workshop" is the workshop's own list of the
 *  install's cards, on any tab; "manuscript" is one card open in it, the tab's card (workshop.tsx). "chat" is the free
 *  chat's reader (#352, chat-reader.tsx), a bottom of its own as the reader is: the tab's conversation, or a draft
 *  awaiting its first line; `{ calls }` is one of its turns' model requests over it (chat-inspect.tsx). */
export type Page =
  | "home"
  | "reader"
  | "chat"
  | "card"
  | "workshop"
  | "manuscript"
  | "timeline"
  | "settings"
  | "writing"
  | "status"
  | "prompt-tree"
  | { inspect: NodeId }
  | { calls: NodeId }
/** A preview can inspect a different story on the same tab. Back restores the address the preview covered. */
export type PromptReturn = { page: "prompt-tree"; story: StoryId | null; card: CardId | null }
/** A tab on the top strip (#123): an address, not data. The story it reads (none: a card's
 *  page, home), the card it is on (its story's card when it has one), its page and the pages under it, and the
 *  reader's scroll as it was left. Every tab reads the one Reading in the slots (reading.ts); tabs.ts is the one
 *  writer of the list. A tab with neither a story, a card nor a chat is a home tab (home at the bottom of its stack).
 *  `chat` is the free chat the tab is on (#352): its id, "draft" for one whose first line is not sent yet (nothing is
 *  written until it is), none on a tab in no chat; a chat tab has no story (the reading slots stay empty under it).
 *  `beside` is the conversation the workshop keeps next to the card (#370, workshop-companion.tsx): no part of the
 *  address, so the story or the chat the workshop was opened from is where its Back still goes. */
export interface Tab {
  id: number
  story: StoryId | null
  card: CardId | null
  chat: StoryId | "draft" | null
  beside?: StoryId | "draft"
  page: Page
  under: (Page | PromptReturn)[]
  scroll?: number
}
const inWorkshop = (t: Pick<Tab, "page" | "under">) => t.page === "manuscript" || t.under.includes("manuscript")
/** The conversation a tab has on the stage: beside the workshop while the tab is in it, else the chat it is on. */
export const conversationOf = (t: Pick<Tab, "chat" | "beside" | "page" | "under">): Tab["chat"] =>
  (inWorkshop(t) ? t.beside : undefined) ?? t.chat
/** What a draft's unsent line and Run settings are kept under: the tab, and beside the workshop a place of its own, so
 *  a line for the assistant never turns up in the tab's own composer. */
export const besideDraft = (tab: number): number => -1 - tab
export const draftKeyOf = (t: Tab): number => (t.beside === "draft" && inWorkshop(t) ? besideDraft(t.id) : t.id)
export type Tabs = { list: readonly Tab[]; active: number }
/** A home tab: no story, no card; a card entered from it is pushed over its home (Back returns there), a story opened
 *  from it makes it that story's tab. */
export const isHome = (t: Pick<Tab, "story" | "card" | "chat">): boolean =>
  t.story === null && t.card === null && t.chat === null
export const tabs = Atom.make<Tabs>({
  list: [{ id: 0, story: null, card: null, chat: null, page: "home", under: [] }],
  active: 0,
}).pipe(Atom.keepAlive)
/** The active tab of the list as given. */
export const activeOf = (s: Tabs): Tab => s.list.find((t) => t.id === s.active)!
/** What the stage shows: the active tab's page, written through the tab (pages.ts). */
export const page = Atom.make((get) => activeOf(get(tabs)).page)
/** What the sidebar stands in (#117, #352): the shelf of every card (with the free chat's entry over it), one card's
 *  workspace (the active tab's card, its story's card or one browsed from the shelf), or the free-chat space (a tab on
 *  a conversation or a draft). The three are peers, one at a time. Derived from the active tab's address, so the
 *  sidebar and the stage never drift apart: a card the tab is on wins (a card opened over a conversation is that
 *  card's workspace until Back), then the chat. */
export type SidebarFocus =
  | { readonly kind: "shelf" }
  | { readonly kind: "card"; readonly id: CardId }
  | { readonly kind: "chat" }
const SHELF: SidebarFocus = { kind: "shelf" }
const CHAT: SidebarFocus = { kind: "chat" }
const focusOf = (t: Pick<Tab, "card" | "chat">): SidebarFocus =>
  t.card !== null ? { kind: "card", id: t.card } : t.chat !== null ? CHAT : SHELF
export const focus = Atom.make((get) => focusOf(activeOf(get(tabs))), {
  equals: (a, b) => a.kind === b.kind && (a.kind !== "card" || (b.kind === "card" && a.id === b.id)),
}).pipe(Atom.keepAlive)
/** The card whose workspace the sidebar shows, none outside one: the one source for the workspace and the card view. */
export const focusCard = Atom.make((get) => {
  const f = get(focus)
  return f.kind === "card" ? f.id : null
}).pipe(Atom.keepAlive)
/** What a home tab's or a chat draft's box holds, keyed by tab id (cleared when the tab closes). */
export const homeDrafts = Atom.make<Readonly<Record<number, ChatDraft>>>({}).pipe(Atom.keepAlive)
export const setHomeDraft = (tabId: number, draft: ChatDraft): void =>
  registry.update(homeDrafts, (m) => {
    if (isEmptyDraft(draft)) {
      if (!(tabId in m)) return m
      const { [tabId]: _, ...rest } = m
      return rest
    }
    return m[tabId] === draft ? m : { ...m, [tabId]: draft }
  })
export const clearHomeDraft = (tabId: number): void => setHomeDraft(tabId, emptyChatDraft)
/** A line that was refused, back in the draft it left (`draftKeyOf`) unless its tab is gone or it holds other words by
 *  now. True while the stage shows that draft. */
export const returnDraft = (key: number, line: ChatDraft): boolean => {
  const strip = registry.get(tabs)
  if (strip.list.some((t) => t.id === key || besideDraft(t.id) === key) && !registry.get(homeDrafts)[key])
    setHomeDraft(key, line)
  const at = activeOf(strip)
  return draftKeyOf(at) === key && conversationOf(at) === "draft"
}
