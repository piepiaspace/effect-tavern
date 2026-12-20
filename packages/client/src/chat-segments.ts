import type { ChatLivePart, ChatLiveStep, ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"

type Work = Exclude<ChatLivePart, { type: "text" }>
export type Chain = {
  type: "chain"
  parts: Work[]
  calls: ChatLiveToolCall[]
}
type Segment = Chain | Extract<ChatLivePart, { type: "text" }>

/** A turn as its reader meets it: the work (reasoning, calls, and what the model said along the way) and the answer it
 *  ends on. The answer is the text after the last piece of work; while the turn runs, the text being written is taken
 *  for it, and joins the work once a call follows. */
export type Aside = { type: "aside"; text: string }
export type Passage = Work | Aside
export interface TurnParts {
  readonly work: readonly Passage[]
  readonly calls: readonly ChatLiveToolCall[]
  readonly answer: string | undefined
}
export const turnParts = (steps: readonly ChatLiveStep[]): TurnParts => {
  const segments = segmentTurnParts(steps)
  let end = segments.length
  while (end > 0 && segments[end - 1].type === "text") end--
  const work: Passage[] = []
  const calls: ChatLiveToolCall[] = []
  for (const s of segments.slice(0, end)) {
    if (s.type === "text") work.push({ type: "aside", text: s.text })
    else {
      work.push(...s.parts)
      calls.push(...s.calls)
    }
  }
  const answer = segments
    .slice(end)
    .map((s) => (s.type === "text" ? s.text : ""))
    .join("\n\n")
  return { work, calls, answer: answer || undefined }
}

// A model step can contain several interleaved passages. Only visible prose breaks a chain.
export const segmentTurnParts = (steps: readonly ChatLiveStep[]): Segment[] => {
  const segments: Segment[] = []
  let chain: Chain | undefined
  for (const { parts } of steps)
    for (const part of parts) {
      if (part.type !== "tool-call" && !part.text.trim()) continue
      if (part.type === "text") {
        segments.push(part)
        chain = undefined
        continue
      }
      if (!chain) {
        chain = { type: "chain", parts: [], calls: [] }
        segments.push(chain)
      }
      chain.parts.push(part)
      if (part.type === "tool-call") chain.calls.push(part.call)
    }
  return segments
}
