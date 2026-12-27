// Prefix diff between consecutive model requests in a free-chat turn (#352).
// Compares wire messages while ignoring Anthropic's rolling cache_control annotations so rolling breakpoints do not
// masquerade as content drift.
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

const withoutCacheControl = (message: Message): unknown => {
  const providerOptions = message.providerOptions
  const anthropic = providerOptions?.anthropic as Record<string, unknown> | undefined
  if (!anthropic || !("cacheControl" in anthropic)) return message
  const { cacheControl: _cacheControl, ...restAnthropic } = anthropic
  const nextOptions: Record<string, unknown> = { ...providerOptions }
  if (Object.keys(restAnthropic).length) nextOptions["anthropic"] = restAnthropic
  else delete nextOptions["anthropic"]
  const { providerOptions: _prev, ...rest } = message
  return Object.keys(nextOptions).length ? { ...rest, providerOptions: nextOptions } : rest
}

const wireFingerprint = (message: Message): string => JSON.stringify(withoutCacheControl(message)) ?? ""

export const splitStepPrefix = (prev: readonly Message[] | undefined, curr: readonly Message[]): StepPrefixSplit => {
  if (!prev || prev.length === 0) {
    return { shared: 0, prevCount: 0, diverged: false, sharedChars: 0, deltaCount: curr.length }
  }
  const limit = Math.min(prev.length, curr.length)
  let shared = 0
  let sharedChars = 0
  while (shared < limit && wireFingerprint(prev[shared]) === wireFingerprint(curr[shared])) {
    sharedChars += messageText(curr[shared]).length
    shared++
  }
  return {
    shared,
    prevCount: prev.length,
    diverged: shared < prev.length,
    sharedChars,
    deltaCount: curr.length - shared,
  }
}
