// What is chosen and typed in the free chat and not sent, for the page's life: a draft's Run settings, by tab (its line
// is the tab's, tab-state.ts), and a conversation's line, with the landed turn that line revises. The story's own is
// composition.ts.
import type { ChatInput, ChatMode, ChatSettings, ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import { normalizeChatSettings, normalizeChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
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

/** A landed line back in the composer (composition.ts `revise`): its turn, and the unsent line it displaced. */
export interface LineRevision {
  readonly node: NodeId
  readonly previous: string
}
export const revisions = Atom.make<Readonly<Record<number, LineRevision>>>({}).pipe(Atom.keepAlive)
export const reviseLine = (id: StoryId, turn: { readonly id: NodeId; readonly input: ChatInput }): void => {
  const previous = registry.get(revisions)[id]?.previous ?? registry.get(lines)[id] ?? ""
  registry.update(revisions, (m) => ({ ...m, [id]: { node: turn.id, previous } }))
  setLine(id, turn.input.text)
}
/** Revising given up: the displaced line restored. */
export const cancelReviseLine = (id: StoryId): void => {
  const r = registry.get(revisions)[id]
  if (!r) return
  registry.update(revisions, (m) => without(m, id))
  setLine(id, r.previous)
}
/** The revision is over (its line landed, or its turn is gone): the displaced line back, unless words are in the box. */
export const endRevision = (id: StoryId): void => {
  if (!registry.get(lines)[id]) return cancelReviseLine(id)
  registry.update(revisions, (m) => without(m, id))
}
/** A conversation closed or deleted: what was unsent in it is gone. */
export const dropLine = (id: StoryId): void => {
  registry.update(revisions, (m) => without(m, id))
  setLine(id, "")
}
