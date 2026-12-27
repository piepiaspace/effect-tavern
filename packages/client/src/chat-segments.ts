import type { ChatInput } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLivePart, ChatLiveStep, ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"

type Work = Exclude<ChatLivePart, { type: "text" }>
export type Chain = {
  type: "chain"
  parts: Work[]
  calls: ChatLiveToolCall[]
}
export type UserInputSegment = {
  readonly type: "user-input"
  readonly mode: "steer" | "followUp"
  readonly input: ChatInput
}
export type Segment = Chain | Extract<ChatLivePart, { type: "text" }> | UserInputSegment

export interface SegmentMemo {
  readonly steps: readonly ChatLiveStep[]
  readonly segments: readonly Segment[]
  /** Number of segments produced after each step index. */
  readonly segCounts: readonly number[]
  /** Whether the segment at `segCounts[s] - 1` was an open chain at the end of step `s`. */
  readonly openChain: readonly boolean[]
}

const sameSegment = (a: Segment | undefined, b: Segment): boolean => {
  if (!a || a.type !== b.type) return false
  if (a.type === "text" && b.type === "text") return a === b || a.text === b.text
  if (a.type === "user-input" && b.type === "user-input") return a.mode === b.mode && a.input === b.input
  if (a.type === "chain" && b.type === "chain") {
    return a.parts.length === b.parts.length && a.parts.every((p, i) => p === b.parts[i])
  }
  return false
}

// A model step can contain several interleaved passages. Only visible prose breaks a chain.
export const segmentTurnParts = (steps: readonly ChatLiveStep[]): Segment[] =>
  segmentTurnPartsIncremental(steps).segments as Segment[]

/** Incremental segmentation preserving object identity for completed segments while only the tail step streams. */
export const segmentTurnPartsIncremental = (steps: readonly ChatLiveStep[], prev?: SegmentMemo): SegmentMemo => {
  let shared = 0
  if (prev) {
    const limit = Math.min(prev.steps.length, steps.length)
    while (shared < limit && prev.steps[shared] === steps[shared]) shared++
    if (shared === steps.length && prev.steps.length === steps.length) return prev
  }

  let segments: Segment[]
  let segCounts: number[]
  let openChain: boolean[]
  let chain: Chain | undefined
  let chainOwned = false

  if (prev && shared > 0) {
    const count = prev.segCounts[shared - 1]
    segments = prev.segments.slice(0, count)
    segCounts = prev.segCounts.slice(0, shared)
    openChain = prev.openChain.slice(0, shared)
    if (prev.openChain[shared - 1]) {
      chain = segments[segments.length - 1] as Chain
      chainOwned = false
    }
  } else {
    segments = []
    segCounts = []
    openChain = []
  }

  const startIndex = Math.max(0, segments.length - 1)
  for (let s = shared; s < steps.length; s++) {
    for (const admitted of steps[s].inputs ?? []) {
      segments.push({ type: "user-input", mode: admitted.mode, input: admitted.input })
      chain = undefined
      chainOwned = false
    }
    for (const part of steps[s].parts) {
      if (part.type !== "tool-call" && !part.text.trim()) continue
      if (part.type === "text") {
        segments.push(part)
        chain = undefined
        chainOwned = false
        continue
      }
      if (!chain) {
        chain = { type: "chain", parts: [], calls: [] }
        chainOwned = true
        segments.push(chain)
      } else if (!chainOwned) {
        chain = { type: "chain", parts: chain.parts.slice(), calls: chain.calls.slice() }
        chainOwned = true
        segments[segments.length - 1] = chain
      }
      chain.parts.push(part)
      if (part.type === "tool-call") chain.calls.push(part.call)
    }
    segCounts.push(segments.length)
    openChain.push(chain !== undefined)
  }

  if (prev) {
    for (let i = startIndex; i < segments.length; i++) {
      const prior = prev.segments[i]
      if (prior && sameSegment(prior, segments[i])) segments[i] = prior
    }
  }

  return { steps, segments, segCounts, openChain }
}
