// Two-gate sticky windowing and Epoch Handoff for the narrator transcript (#332 Stage C).
// Active transcript grows monotonically until swapCeiling, then swaps once to a sticky NodeId anchor
// (aligned to a prewarmed prose handoff when available) while keeping >= 4 turns and >= 1 fixed assistant reply.
import type { Msg } from "./fragment.ts"
import type { NodeId } from "./ids.ts"
import { prose, type Turn } from "./journal.ts"

export const boundaryIndex = (path: readonly Turn[]) =>
  Math.max(
    0,
    path.findLastIndex((t) => t.boundary === true),
  )
export const epoch = (path: readonly Turn[]) => path.slice(boundaryIndex(path))

export interface Summary {
  from: number
  to: number
  text: string
}

export interface Policy {
  /** Target active window tokens to keep after a swap. */
  readonly lowTarget: number
  /** Active window watermark (tokens) where the background handoff job (dreamer.ts `prepareHandoff`) prewarms a
   *  standby handoff, whether or not the story dreams. */
  readonly prewarm: number
  /** Active window ceiling (tokens) that triggers an instant sticky swap. */
  readonly swapCeiling: number
  /** Minimum turns always kept in the active tail (locks Gemini's fixed model-turn cache anchor). */
  readonly keep: number
}

export const DEFAULT_CONTEXT_TOKENS = 128_000
export const LOW_TARGET_CAP = 16_000
export const PREWARM_CAP = 32_000
export const SWAP_CEILING_CAP = 48_000
export const MIN_KEEP_TURNS = 4
export const share = 0.5
export const reserve = 8_000

export const policyFor = (contextTokens?: number, threshold = share): Policy => {
  const ratio = Number.isFinite(threshold) ? Math.max(0.1, Math.min(1, threshold)) : share
  if (ratio >= 1) {
    return {
      lowTarget: Number.POSITIVE_INFINITY,
      prewarm: Number.POSITIVE_INFINITY,
      swapCeiling: Number.POSITIVE_INFINITY,
      keep: MIN_KEEP_TURNS,
    }
  }
  const window = contextTokens ?? DEFAULT_CONTEXT_TOKENS
  const budget = Math.floor(window * ratio)
  const effectiveReserve = Math.min(reserve, Math.floor(budget * 0.25))
  const usable = Math.max(0, budget - effectiveReserve)
  const swapCeiling = Math.min(SWAP_CEILING_CAP, usable)
  const prewarm = Math.min(PREWARM_CAP, Math.floor((swapCeiling * 2) / 3))
  const lowTarget = Math.min(LOW_TARGET_CAP, Math.floor(swapCeiling / 3))
  return { lowTarget, prewarm, swapCeiling, keep: MIN_KEEP_TURNS }
}

const hasInput = (t: Turn): boolean => Boolean(t.input.text || t.input.note || t.input.invoke?.length)
const hasAssistantReply = (t: Turn): boolean => prose(t).trim().length > 0

/** Sticky window start index within `turns` (already sliced from `boundaryIndex`), or 0 when unswapped. */
export const stickyStartIndex = (turns: readonly Turn[]): number => {
  for (let i = turns.length - 1; i >= 0; i--) {
    const target = turns[i].windowStart
    if (target === undefined) continue
    const idx = turns.findIndex((t) => t.id === target)
    return idx > 0 ? idx : 0
  }
  return 0
}

/** Latest prewarmed prose handoff in the folded prefix `turns[0..start-1]`, or undefined when none exists. */
export const handoffBefore = (turns: readonly Turn[], start: number): Summary | undefined => {
  if (start <= 0) return undefined
  for (let i = start - 1; i >= 0; i--) {
    const text = turns[i].handoff?.trim()
    if (text) return { from: turns[0].id, to: turns[i].id, text }
  }
  return undefined
}

/** Whether `turns.slice(start)` starts cleanly on a user-input turn (when `start > 0`) and holds >= 1 fixed assistant reply. */
const validCutStart = (turns: readonly Turn[], start: number): boolean => {
  if (start > 0 && !hasInput(turns[start])) return false
  return turns.slice(start).some(hasAssistantReply)
}

/** Computes a new sticky start index within `turns` when the active window exceeds `p.swapCeiling`, else undefined.
 *  Prefers aligning directly after the latest prewarmed `handoff` so handoff + tail have zero gap and zero overlap,
 *  while always keeping >= `p.keep` turns, a user-input start turn (no dropped passage), and >= 1 fixed assistant reply. */
export const chooseSwapStart = (
  turns: readonly Turn[],
  currentStart: number,
  cost: (t: Turn) => number,
  headCost: number,
  p: Policy,
  precomputedActiveTokens?: number,
): number | undefined => {
  if (!Number.isFinite(p.swapCeiling)) return undefined
  let activeTokens = precomputedActiveTokens ?? headCost
  if (precomputedActiveTokens === undefined) {
    for (let i = currentStart; i < turns.length; i++) activeTokens += cost(turns[i])
  }
  if (activeTokens <= p.swapCeiling) return undefined

  let maxStart = turns.length - p.keep
  while (maxStart > currentStart && !validCutStart(turns, maxStart)) maxStart--
  if (maxStart <= currentStart) return undefined

  // Prefer aligning right after the latest warm-standby handoff in [currentStart, maxStart - 1]
  for (let i = maxStart - 1; i >= currentStart; i--) {
    if (!turns[i].handoff?.trim()) continue
    const aligned = i + 1
    let alignedTokens = headCost
    for (let j = aligned; j < turns.length; j++) alignedTokens += cost(turns[j])
    if (alignedTokens <= p.swapCeiling && validCutStart(turns, aligned)) return aligned
    break
  }

  // Fallback: retain roughly lowTarget tokens from the newest end, clamped to [currentStart + 1, maxStart]
  let targetStart = turns.length
  let keptTokens = headCost
  while (targetStart > currentStart + 1) {
    const nextCost = cost(turns[targetStart - 1])
    if (keptTokens + nextCost > p.lowTarget && turns.length - targetStart >= p.keep) break
    keptTokens += nextCost
    targetStart--
  }
  const candidate = Math.min(maxStart, Math.max(currentStart + 1, targetStart))
  let chosen = candidate
  while (chosen > currentStart && !validCutStart(turns, chosen)) chosen--
  return chosen > currentStart ? chosen : undefined
}

export interface ActiveWindow {
  readonly boundary: number
  readonly turns: readonly Turn[]
  readonly start: number
  readonly absolute: number
  readonly tokens: number
  /** Active window tokens before any swap computed on this turn (used by `needsPrewarm` when a turn jumps across `swapCeiling`). */
  readonly preSwapTokens: number
  readonly summary: Summary | undefined
  /** True when a handoff exists in the active window and the uncovered tail after it is still below `p.prewarm`. */
  readonly hasPrewarmedHandoff: boolean
  readonly swapStart: number | undefined
  readonly swapNodeId: NodeId | undefined
}

/** Resolves the current epoch's sticky window, token watermark, handoff summary, and whether a swap is due. */
export const resolveWindow = (
  path: readonly Turn[],
  cost: (t: Turn) => number,
  headCost: number,
  p: Policy,
): ActiveWindow => {
  const boundary = boundaryIndex(path)
  const turns = path.slice(boundary)
  const start = stickyStartIndex(turns)
  const measureFrom = (from: number) => {
    let activeTokens = headCost
    let lastHandoffIdx = -1
    let tokensAfterHandoff = 0
    for (let i = from; i < turns.length; i++) {
      const c = cost(turns[i])
      activeTokens += c
      if (turns[i].handoff?.trim()) {
        lastHandoffIdx = i
        tokensAfterHandoff = 0
      } else if (lastHandoffIdx >= 0) {
        tokensAfterHandoff += c
      }
    }
    return {
      tokens: activeTokens,
      hasPrewarmedHandoff: p.prewarm > 0 && lastHandoffIdx >= from && tokensAfterHandoff < p.prewarm,
    }
  }
  const beforeSwap = measureFrom(start)
  const swapStart = chooseSwapStart(turns, start, cost, headCost, p, beforeSwap.tokens)
  const effectiveStart = swapStart ?? start
  const metrics = swapStart !== undefined ? measureFrom(effectiveStart) : beforeSwap
  return {
    boundary,
    turns,
    start: effectiveStart,
    absolute: boundary + effectiveStart,
    tokens: metrics.tokens,
    preSwapTokens: beforeSwap.tokens,
    summary: handoffBefore(turns, effectiveStart),
    hasPrewarmedHandoff: metrics.hasPrewarmedHandoff,
    swapStart,
    swapNodeId: swapStart !== undefined ? turns[swapStart].id : undefined,
  }
}

/** The narrator's transcript: each turn's line and the prose that answered it. A turn with no prose says nothing here:
 *  its line was never answered, and what it did stands in the state (Cut 3 folds its narrative into an interlude). */
export const narratorHistory = (path: readonly Turn[], sum?: Summary, start = 0): Msg[] => {
  path = epoch(path).slice(start)
  if (start > 0) {
    const first = path.findIndex(hasInput)
    path = first < 0 ? [] : path.slice(first)
  }
  return [
    ...(sum
      ? [
          {
            role: "system",
            text: sum.text,
            summaryRange: { from: sum.from, to: sum.to },
            source: { kind: "story", label: "summary", summaryRange: { from: sum.from, to: sum.to } },
          } as Msg,
        ]
      : []),
    ...path.filter(hasAssistantReply).flatMap((t): Msg[] => [
      ...(hasInput(t)
        ? [
            {
              role: "user",
              text: t.input.text.trim() ? t.input.text : "Continue.",
              nodeId: t.id,
              source: { kind: "story", label: "turn.input", nodeId: t.id },
            } as Msg,
          ]
        : []),
      {
        role: "assistant",
        text: prose(t),
        parts: t.reply,
        nodeId: t.id,
        source: { kind: "story", label: "turn.reply", nodeId: t.id },
      },
    ]),
  ]
}
