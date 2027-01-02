// The free-chat space's ways on the stage (#352), beside pages.ts: into the space (its draft, or the conversation the tab
// is on), a new conversation (the sidebar stays in the space, the stage a clean draft whose Run settings can be chosen
// before the first line), a conversation picked from the list, and the first line itself, from the draft or from Home:
// the conversation opened in one step and the tab on its reader at once, named the moment the server has (nothing is
// written before the line, so no empty conversation exists). Conversations deleted leave their tabs on a draft; a
// failed turn, a story's or a conversation's own, opens as a conversation bound to it, in a tab of its own so what it
// is about stays where it was.
import type { ChatIncidentGrant, ChatInput } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import { chatRows, fetchChats, remove } from "./chat-rows.ts"
import * as chat from "./chat-state.ts"
import { draftSettings } from "./chat-lines.ts"
import { chatIncident, incident } from "./chat-wire.ts"
import { open, reached } from "./pages.ts"
import { reading } from "./reading.ts"
import { activeOf, conversationOf, draftKeyOf, homeDrafts, tabs, type Tab } from "./tab-state.ts"
import { add, edit, forgetChats, navigate, opened, openChatTab, openStoryTab } from "./tabs.ts"
import { log } from "./turn-state.ts"

const tab = () => activeOf(registry.get(tabs))

/** The tab onto a conversation (or a draft), the reading slots emptied under it and the conversation on the stage. */
export const onChat = (to: Exclude<Tab["chat"], null>, patch: Pick<Tab, "beside"> = {}): Promise<void> => {
  edit({ story: null, card: null, chat: to, page: "chat", under: [], scroll: undefined, ...patch })
  return navigate(async (valid) => {
    await reading.activate(null)
    if (valid()) await chat.activate(to)
  })
}

/** The shelf's free-chat entry: the space, on the conversation the tab is already in, else a draft. */
export const toChats = (): Promise<void> => {
  const t = tab()
  if (t.chat !== null) {
    if (t.page !== "chat" || t.card !== null) edit({ page: "chat", under: [], card: null })
    return Promise.resolve()
  }
  return onChat("draft")
}
export const focusComposer = (): void => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.focus()

/** Something typed or chosen in the tab's own box and not sent. */
export const holdsDraft = (tab: number): boolean =>
  !!registry.get(homeDrafts)[tab] || Object.keys(registry.get(draftSettings)[tab] ?? {}).length > 0
/** Keep an unfinished draft in its own tab. An empty draft is already ready to type into. */
export const newChat = (): Promise<void> => {
  const t = tab()
  if (t.chat !== "draft" || t.page !== "chat") return onChat("draft")
  if (registry.get(chat.running) || holdsDraft(t.id)) return add("chat")
  focusComposer()
  return Promise.resolve()
}
export const openChat = (id: StoryId): Promise<void> =>
  tab().chat === id && registry.get(chat.held)?.id === id
    ? tab().page === "chat"
      ? Promise.resolve()
      : (edit({ page: "chat", under: [], card: null }), Promise.resolve())
    : onChat(id)

/** The first line, from a draft or from Home: the tab is on the conversation's reader at once, the line drawn as sent;
 *  the conversation is opened on the draft's Run settings and the tab named onto it once the server has. A tab that
 *  went elsewhere meanwhile is left where it went (the conversation is in the list). */
export const sendFirst = (input: ChatInput): Promise<void> => {
  const t = tab()
  const beside = t.page === "manuscript" && conversationOf(t) === "draft" // the workshop stays where it is
  const from = draftKeyOf(t)
  const settings = registry.get(draftSettings)[from] ?? {}
  if (!beside && (t.chat !== "draft" || t.page !== "chat"))
    edit({ story: null, card: null, chat: "draft", page: "chat", under: [] })
  void chat.begin(input, settings, (id) => {
    void fetchChats().catch(() => {})
    return opened(from, id)
  })
  return beside ? Promise.resolve() : navigate(() => reading.activate(null))
}

/** The tab has a conversation to stand beside the workshop: the one put there, whatever its mode, else the tab's own
 *  when it is Agent's. */
export const talkHere = (): boolean => {
  const t = activeOf(tabs())
  if (t.beside !== undefined) return true
  const on = conversationOf(t)
  if (on === null) return false
  if (on === "draft") return draftSettings()[draftKeyOf(t)]?.mode === "agent"
  const open = chat.held()
  return (open?.id === on ? open : chatRows().find((r) => r.id === on))?.settings.mode === "agent"
}

/** One of the open conversation's turns, its model requests as sent (chat-inspect.tsx). */
export const openCalls = (node: NodeId): void => open({ calls: node })

export const deleteChats = async (ids: readonly StoryId[]): Promise<void> => {
  const deleted = await remove(ids)
  const on = conversationOf(tab())
  forgetChats(deleted)
  if (typeof on === "number" && deleted.includes(on))
    await navigate(async () => {
      // the chats are gone whether or not the story on its way into the slots gets there
      await Promise.all([reading.activate(tab().story).catch(() => {}), chat.activate(conversationOf(tab()))])
    })
}

const openBound = async (id: StoryId): Promise<void> => {
  await fetchChats().catch(() => {})
  await openChatTab(id)
}
/** "Analyze in free chat" on a story's failed node: its evidence frozen into a conversation bound to it (the same
 *  conversation for the same call), in the tab already on it or one of its own, so the story stays where it was. */
export const analyze = async (story: StoryId, node: NodeId): Promise<void> => openBound(await incident(story, node))
/** The same on a conversation's own failed turn. */
export const analyzeChat = async (id: StoryId, node: NodeId): Promise<void> => openBound(await chatIncident(id, node))

/** Back from an incident to the turn it is about, in the tab of the story or the conversation it failed in: the
 *  incident keeps its own. A turn off the line read there now is read on its Inspect page, a conversation's on its
 *  requests. */
export const toIncident = async ({ source, conversationId: id, nodeId: node }: ChatIncidentGrant): Promise<void> => {
  const ofChat = source === "chat"
  if (!(await reached(() => (ofChat ? openChatTab(id) : openStoryTab(id))))) return
  // the reader puts its own scroll back, or lands on its live edge, on the first frame (reader-follow.tsx)
  await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))
  const at = document.getElementById(ofChat ? `chat-node-${node}` : `node-${node}`)
  if (at) at.scrollIntoView({ block: "start", behavior: "instant" })
  else if (ofChat) {
    const on = registry.get(chat.held)
    if (on?.id === id && on.log.nodes.has(node)) openCalls(node)
  } else if (registry.get(log).nodes.has(node)) open({ inspect: node })
}
