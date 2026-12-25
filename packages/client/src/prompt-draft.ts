// What a free chat's box holds and has not sent, on Home, in a draft and in a conversation alike: the line, the texts
// attached to it and the objects it names. It becomes the turn's input as it stands, and a turn's input comes back as it.
import type { PromptInput, PromptRef, TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"

export interface ChatDraft {
  readonly text: string
  readonly attachments: readonly TextAttachment[]
  readonly refs: readonly PromptRef[]
}
export const emptyChatDraft: ChatDraft = { text: "", attachments: [], refs: [] }
export const lineOf = (text: string): ChatDraft => ({ ...emptyChatDraft, text })
export const draftOf = ({ text, attachments = [], refs = [] }: PromptInput): ChatDraft => ({ text, attachments, refs })
export const inputOf = ({ text, attachments, refs }: ChatDraft): PromptInput => ({
  text,
  ...(attachments.length && { attachments }),
  ...(refs.length && { refs }),
})
export const isEmptyDraft = (d: ChatDraft): boolean => !d.text && !d.attachments.length && !d.refs.length

/** The one line waiting for the turn in flight to land. `parked`: it goes only when the player says so, the turn having
 *  failed or been stopped, or the reader having left. */
export interface Queued<D> {
  readonly line: D
  readonly parked: boolean
}
