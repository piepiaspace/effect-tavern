// What is chosen and typed in the free chat and not sent, for the page's life: a draft's Run settings, by tab (its line
// is the tab's, tab-state.ts), and a conversation's line, with the landed turn that line revises. The story's own is
// composition.ts.
import type { ChatInput, ChatMode, ChatSettings, ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import { normalizeChatSettings, normalizeChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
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

export const lines = Atom.make<Readonly<Record<number, string>>>({}).pipe(Atom.keepAlive)
export const setLine = (id: StoryId, text: string): void =>
  registry.update(lines, (m) => (!text ? without(m, id) : m[id] === text ? m : { ...m, [id]: text }))

/** The conversations' lines being revised. */
export const revisions = Atom.make<Readonly<Record<number, Revision<string>>>>({}).pipe(Atom.keepAlive)
const empty = (line: string): boolean => !line
const desk = (id: StoryId): Desk<string> => ({
  box: registry.get(lines)[id] ?? "",
  revising: registry.get(revisions)[id] ?? null,
})
const setDesk = (id: StoryId, { box, revising }: Desk<string>): void => {
  setLine(id, box)
  registry.update(revisions, (m) => (revising ? (m[id] === revising ? m : { ...m, [id]: revising }) : without(m, id)))
}
export const reviseLine = (id: StoryId, turn: { readonly id: NodeId; readonly input: ChatInput }): void =>
  setDesk(id, open(desk(id), turn.id, "text", turn.input.text))
/** Revising given up: the displaced line restored. */
export const cancelReviseLine = (id: StoryId): void => setDesk(id, cancel(desk(id)))
/** The box and its revision leave with the request (chat-state.ts `outgoing`), sent as `line`. */
export const takeOffLine = (id: StoryId, line: string): Sent<string> => {
  const { revising } = desk(id)
  setDesk(id, { box: "", revising: null })
  return { line, revising }
}
/** The sent line has its node. */
export const landLine = (id: StoryId, sent: Sent<string>): void => setDesk(id, land(desk(id), sent, empty))
/** The sent line became no node. */
export const refuseLine = (id: StoryId, sent: Sent<string>): void => setDesk(id, refuse(desk(id), sent, empty))
/** A conversation closed or deleted: what was unsent in it is gone. */
export const dropLine = (id: StoryId): void => setDesk(id, { box: "", revising: null })
