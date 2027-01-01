// Prefix diff between consecutive model requests in a free-chat turn (#352).
// Compares wire messages while ignoring Anthropic's rolling cache_control annotations so rolling breakpoints do not
// masquerade as content drift.
import { sharedWirePrefix } from "@effect-tavern/provider/src/cache-wire.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { messageText } from "./prompt-tree-state.ts"

export interface StepPrefixSplit {
  /** Number of leading messages identical to the previous step. */
  readonly shared: number
  /** Message count of the previous step (0 on the first step). */
  readonly prevCount: number
  /** True when the previous step had messages and the prefix changed or shrank. */
  readonly diverged: boolean
  /** Character count across the shared leading messages. */
  readonly sharedChars: number
  /** Number of messages in this step after the shared prefix. */
  readonly deltaCount: number
}

export const splitStepPrefix = (prev: readonly Message[] | undefined, curr: readonly Message[]): StepPrefixSplit => {
  if (!prev || prev.length === 0) {
    return { shared: 0, prevCount: 0, diverged: false, sharedChars: 0, deltaCount: curr.length }
  }
  const shared = sharedWirePrefix(prev, curr)
  let sharedChars = 0
  for (let i = 0; i < shared; i++) {
    sharedChars += messageText(curr[i]).length
  }
  return {
    shared,
    prevCount: prev.length,
    diverged: shared < prev.length,
    sharedChars,
    deltaCount: curr.length - shared,
  }
}
