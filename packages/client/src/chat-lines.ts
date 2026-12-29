// What is chosen and typed in the free chat and not sent: a draft's Run settings, by tab (its line is the tab's,
// tab-state.ts), and a conversation's line, with the landed turn that line revises and the one line waiting for the turn
// in flight. The device keeps them (draft-store.ts, tabs.ts). The story's own is composition.ts.
import type { ChatInput, ChatMode, ChatSettings, ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import { normalizeChatSettings, normalizeChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { type ChatDraft, draftOf, emptyChatDraft, isEmptyDraft, type Queued } from "./prompt-draft.ts"
import { cancel, type Desk, land, open, refuse, type Revision, type Sent } from "./revision.ts"
import { clearHomeDraft } from "./tab-state.ts"

const without = <A>(m: Readonly<Record<number, A>>, tab: number) => {
  if (!(tab in m)) return m
  const { [tab]: _, ...rest } = m
  return rest
}

/** A draft's Run settings, by tab: chosen before the first line, sent with it. */
export const draftSettings = Atom.make<Readonly<Record<number, ChatSettings>>>({}).pipe(Atom.keepAlive)
export type DraftSettingsPatch = ChatSettingsPatch & { readonly mode?: ChatMode | null }
export const setDraftSettings = (tab: number, patch: DraftSettingsPatch): void =>
  registry.update(draftSettings, (m) => {
    const next: Record<string, unknown> = { ...m[tab] }
    const { mode, ...rest } = patch
    for (const [key, value] of Object.entries(normalizeChatSettingsPatch(rest)))
      if (value === null) delete next[key]
      else next[key] = value
    if (mode !== undefined) {
      if (mode === "agent") next["mode"] = mode
      else delete next["mode"]
    }
    return { ...m, [tab]: normalizeChatSettings(next) }
  })
export const dropDraft = (tab: number): void => {
  clearHomeDraft(tab)
  registry.update(draftSettings, (m) => without(m, tab))
}

/** A draft's Run settings under another key, over what was there; its line is tab-state.ts `homeDrafts`. */
export const moveDraftSettings = (from: number, to: number): void =>
  registry.update(draftSettings, (m) => {
    const { [from]: moved, ...rest } = m
    return moved ? { ...rest, [to]: moved } : without(rest, to)
  })

export const lines = Atom.make<Readonly<Record<number, ChatDraft>>>({}).pipe(Atom.keepAlive)
export const setLine = (id: StoryId, line: ChatDraft): void =>
  registry.update(lines, (m) => (isEmptyDraft(line) ? without(m, id) : m[id] === line ? m : { ...m, [id]: line }))

/** A conversation's next line, sent when the turn in flight lands (chat-state.ts `sendNext`). */
export const queued = Atom.make<Readonly<Record<number, Queued<ChatDraft>>>>({}).pipe(Atom.keepAlive)
export const setQueued = (id: StoryId, next: Queued<ChatDraft> | null): void =>
  registry.update(queued, (m) => (next ? { ...m, [id]: next } : without(m, id)))
export const parkNext = (id: StoryId): void => {
  const next = registry.get(queued)[id]
  if (next && !next.parked) setQueued(id, { ...next, parked: true })
}
/** The waiting line, out of its slot: none while it is parked, and `ok` false parks it. */
export const takeNext = (id: StoryId, ok: boolean): ChatDraft | null => {
  const next = registry.get(queued)[id]
  if (!next || next.parked) return null
  if (!ok) return (parkNext(id), null)
  setQueued(id, null)
  return next.line
}

/** The conversations' lines being revised. */
export const revisions = Atom.make<Readonly<Record<number, Revision<ChatDraft>>>>({}).pipe(Atom.keepAlive)
const desk = (id: StoryId): Desk<ChatDraft> => ({
  box: registry.get(lines)[id] ?? emptyChatDraft,
  revising: registry.get(revisions)[id] ?? null,
})
const setDesk = (id: StoryId, { box, revising }: Desk<ChatDraft>): void => {
  setLine(id, box)
  registry.update(revisions, (m) => (revising ? (m[id] === revising ? m : { ...m, [id]: revising }) : without(m, id)))
}
export const reviseLine = (id: StoryId, turn: { readonly id: NodeId; readonly input: ChatInput }): void =>
  setDesk(id, open(desk(id), turn.id, "text", draftOf(turn.input)))
/** Revising given up: the displaced line restored. */
export const cancelReviseLine = (id: StoryId): void => setDesk(id, cancel(desk(id)))
/** The box and its revision leave with the request (chat-state.ts `outgoing`), sent as `line`. */
export const takeOffLine = (id: StoryId, line: ChatDraft): Sent<ChatDraft> => {
  const { revising } = desk(id)
  setDesk(id, { box: emptyChatDraft, revising: null })
  return { line, revising }
}
/** The sent line has its node. */
export const landLine = (id: StoryId, sent: Sent<ChatDraft>): void => setDesk(id, land(desk(id), sent, isEmptyDraft))
/** The sent line became no node. With other words in the box by then, it waits in the slot instead. */
export const refuseLine = (id: StoryId, sent: Sent<ChatDraft>): void => {
  const now = desk(id)
  const back = refuse(now, sent, isEmptyDraft)
  if (back !== now) return setDesk(id, back)
  if (!sent.revising && !registry.get(queued)[id]) setQueued(id, { line: sent.line, parked: true })
}
/** A conversation closed or deleted: what was unsent in it is gone. */
export const dropLine = (id: StoryId): void => {
  setDesk(id, { box: emptyChatDraft, revising: null })
  setQueued(id, null)
}
