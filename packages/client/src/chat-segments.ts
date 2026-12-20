import type { ChatLivePart, ChatLiveStep, ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"

type Work = Exclude<ChatLivePart, { type: "text" }>
export type Chain = {
  type: "chain"
  parts: Work[]
  calls: ChatLiveToolCall[]
}
export type Segment = Chain | Extract<ChatLivePart, { type: "text" }>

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
