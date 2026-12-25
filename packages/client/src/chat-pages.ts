// The free-chat space's ways on the stage (#352), beside pages.ts: into the space (its draft, or the conversation the tab
// is on), a new conversation (the sidebar stays in the space, the stage a clean draft whose Run settings can be chosen
// before the first line), a conversation picked from the list, and the first line itself, from the draft or from Home:
// the conversation opened in one step and the tab on its reader at once, named the moment the server has (nothing is
// written before the line, so no empty conversation exists). Conversations deleted leave their tabs on a draft; a
// story's failed node opens as a conversation bound to it, in a tab of its own so the story stays where it was.
import type { ChatInput } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import * as chat from "./chat-state.ts"
import { draftSettings, lines, setDraftSettings, setLine } from "./chat-lines.ts"
import { incident } from "./chat-wire.ts"
import { open, reached } from "./pages.ts"
import { reading } from "./reading.ts"
import { activeOf, conversationOf, draftOf, homeDrafts, setHomeDraft, tabs, type Tab } from "./tab-state.ts"
import { add, edit, forgetChats, navigate, opened, openChatTab, openStoryTab } from "./tabs.ts"
import { log } from "./turn-state.ts"

const tab = () => activeOf(registry.get(tabs))

/** The tab onto a conversation (or a draft), the reading slots emptied under it and the conversation on the stage. */
const onChat = (to: Exclude<Tab["chat"], null>): Promise<void> => {
  edit({ story: null, card: null, chat: to, page: "chat", under: [], scroll: undefined })
  return navigate(async (valid) => {
    await reading.activate(null)
    if (valid()) await chat.activate(to, valid)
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

/** Keep an unfinished draft in its own tab. An empty draft is already ready to type into. */
export const newChat = (): Promise<void> => {
  const t = tab()
  if (t.chat !== "draft" || t.page !== "chat") return onChat("draft")
  if (
    registry.get(chat.running) ||
    registry.get(homeDrafts)[t.id] ||
    Object.keys(registry.get(draftSettings)[t.id] ?? {}).length
  )
    return add("chat")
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
  const from = draftOf(t)
  const settings = registry.get(draftSettings)[from] ?? {}
  if (!beside && (t.chat !== "draft" || t.page !== "chat"))
    edit({ story: null, card: null, chat: "draft", page: "chat", under: [] })
  void chat.begin(input, settings, (id) => {
    void chat.fetchChats().catch(() => {})
    return opened(from, id)
  })
  return beside ? Promise.resolve() : navigate(() => reading.activate(null))
}

/** What the workshop still holds unsaved, written before a line goes out beside it (workshop.tsx sets it while a card
 *  is on its desk): Agent reads the card off the shelf. False when the save did not go through, and says so itself. */
export const workshopDesk: {
  flush?: () => Promise<boolean>
  lock?: <T>(run: () => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false }>
} = {}
export const flushDesk = (): Promise<boolean> | undefined =>
  tab().page === "manuscript" ? workshopDesk.flush?.() : undefined
/** Lock the open card desk while an external draft apply/reload runs against the shelf, flushing pending edits first. */
export const withDeskLock = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
  if (tab().page !== "manuscript" || !workshopDesk.lock) return run()
  const res = await workshopDesk.lock(run)
  return res.ok ? res.value : undefined
}

/** The tab's conversation is Agent's. */
export const agentHere = (): boolean => {
  const t = activeOf(tabs())
  const on = conversationOf(t)
  if (on === null) return false
  if (on === "draft") return draftSettings()[draftOf(t)]?.mode === "agent"
  const open = chat.held()
  return (open?.id === on ? open : chat.chatRows().find((r) => r.id === on))?.settings.mode === "agent"
}

/** Agent beside the workshop: the conversation already there, else a draft of its own, with `line` in its composer after
 *  what is typed in it. A playground conversation the workshop was opened from is no place for the line. */
export const talkBeside = (line?: string): void => {
  if (!agentHere()) edit({ beside: "draft" })
  const t = tab()
  const on = conversationOf(t)
  if (on === "draft") setDraftSettings(draftOf(t), { mode: "agent" })
  if (!line) return
  const typed = typeof on === "number" ? registry.get(lines)[on] : registry.get(homeDrafts)[draftOf(t)]
  const text = typed?.trim() && typed !== line ? `${typed}\n\n${line}` : line
  if (typeof on === "number") setLine(on, text)
  else setHomeDraft(draftOf(t), text)
}

/** A line for the assistant, waiting in the composer of a draft in a tab of its own: only the player sends it. */
export const askAssistant = (line: string): Promise<void> => {
  const shown = add("chat")
  const { id } = tab()
  setHomeDraft(id, line)
  setDraftSettings(id, { mode: "agent" })
  return shown
}

/** One of the open conversation's turns, its model requests as sent (chat-inspect.tsx). */
export const openCalls = (node: NodeId): void => open({ calls: node })

export const deleteChats = async (ids: readonly StoryId[]): Promise<void> => {
  const deleted = await chat.remove(ids)
  const on = conversationOf(tab())
  forgetChats(deleted)
  if (typeof on === "number" && deleted.includes(on))
    await navigate((valid) => chat.activate(conversationOf(tab()), valid))
}

/** "Analyze in free chat" on a story's failed node: its evidence frozen into a conversation bound to it (the same
 *  conversation for the same call), in the tab already on it or one of its own, so the story stays where it was. */
export const analyze = async (story: StoryId, node: NodeId): Promise<void> => {
  const id = await incident(story, node)
  await chat.fetchChats().catch(() => {})
  await openChatTab(id)
}

/** Back from an incident to the turn it is about, in the story's own tab: the conversation keeps its own. A turn off the
 *  line the story reads now is read on its Inspect page. */
export const toIncident = async (story: StoryId, node: NodeId): Promise<void> => {
  if (!(await reached(() => openStoryTab(story)))) return
  // the reader puts its own scroll back, or lands on its live edge, on the first frame (reader-follow.tsx)
  await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))
  const at = document.getElementById(`node-${node}`)
  if (at) at.scrollIntoView({ block: "start", behavior: "instant" })
  else if (registry.get(log).nodes.has(node)) open({ inspect: node })
}
