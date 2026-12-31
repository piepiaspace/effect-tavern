// Shared retired-window projection primitives for Story (<chronicle>) and Chat (<observations>).
// Both tracks follow the same pure three-stage seam:
//   1. Readable ancestor chain (`memoryPath`: `memoryEpoch(path, opens)` for Story, full `chain` for Chat)
//   2. Active recent verbatim window (`activeWindowIds`: suffix of `path` still sent verbatim)
//   3. Retired prefix `[memoryStart .. windowStart)` -> bounded chronological selection of summaries
//      whose covered nodes have ALL exited the active window (never summarizing what is still verbatim).
import type { NodeId } from "./ids.ts"

/** The prefix of `memoryPath` that has exited the active verbatim window, plus its node-id set and inclusive range.
 *  Never short-circuits on `window.cut.cutAfter === undefined`: when a Story opens a new `chapter`, the prior chapter
 *  (after the last `reset`) is still in `memoryPath` and absent from `activeWindowIds`, so it is retired whole. */
export interface RetiredWindowRange<N extends { readonly id: NodeId } = { readonly id: NodeId }> {
  /** Retired nodes in chronological order (oldest to newest), strictly before the active window. */
  readonly nodes: readonly N[]
  /** Fast membership set of `nodes.map((n) => n.id)`. */
  readonly ids: ReadonlySet<NodeId>
  /** First retired node id, if any. */
  readonly fromNode?: NodeId
  /** Last retired node id, if any. */
  readonly toNode?: NodeId
}

/** Compute the prefix of `memoryPath` that is no longer inside `activeWindowIds`.
 *  `memoryPath` must be in chronological (ancestor-to-descendant) order. When `activeWindowIds` is empty (e.g. a
 *  chapter's opening beat, or a free chat whose latest turn exceeded the window ceiling), all of `memoryPath` is retired. */
export const retiredWindowRange = <N extends { readonly id: NodeId }>(
  memoryPath: readonly N[],
  activeWindowIds: ReadonlySet<NodeId>,
): RetiredWindowRange<N> => {
  if (!memoryPath.length) return { nodes: [], ids: new Set() }
  const firstActive = activeWindowIds.size === 0 ? -1 : memoryPath.findIndex((n) => activeWindowIds.has(n.id))
  const nodes = firstActive === -1 ? memoryPath : memoryPath.slice(0, firstActive)
  const ids = new Set(nodes.map((n) => n.id))
  return {
    nodes,
    ids,
    ...(nodes.length > 0 && { fromNode: nodes[0].id, toNode: nodes[nodes.length - 1].id }),
  }
}

/** A candidate retired-window summary item (Story chronicle entry or Chat observation slice). */
export interface RetiredSummaryItem {
  /** Ancestor node ids covered by this summary item. Empty lists are never eligible. */
  readonly nodeIds: readonly NodeId[]
  /** Estimated token cost of rendering this item into the prompt. */
  readonly tokens: number
}

/** Bounded chronological selection of retired-window summaries with observable metadata for Inspector & diagnostics. */
export interface RetiredSummarySelection<T extends RetiredSummaryItem> {
  /** Selected items in chronological order (oldest to newest), fitting within `maxTokens`. */
  readonly items: readonly T[]
  /** Sum of non-negative token costs across `items`. */
  readonly tokens: number
  /** Token budget cap applied. */
  readonly maxTokens: number
  /** Count of earlier eligible (fully retired) items omitted because adding them would exceed `maxTokens`. */
  readonly omittedByBudget: number
  /** Count of candidate items skipped because `nodeIds` was empty or contained any node not in `retired.ids`
   *  (e.g. still inside `activeWindowIds` or outside `memoryPath`). */
  readonly skippedIneligible: number
  /** Count of nodes in `retired.nodes` not covered by any eligible summary item (unsummarized or straddling the cut). */
  readonly uncoveredCount: number
  /** First uncovered retired node id, if any. */
  readonly uncoveredFrom?: NodeId
  /** Last uncovered retired node id, if any. */
  readonly uncoveredTo?: NodeId
}

/** Select the newest contiguous suffix of fully-retired summary items within `maxTokens`, returned in chronological
 *  order (oldest to newest). An item is eligible iff its `nodeIds` is non-empty and EVERY id lies in `retired.ids`
 *  (zero overlap with the active verbatim window, zero leakage from before `memoryStart`). */
export const selectRetiredSummaries = <T extends RetiredSummaryItem>(
  candidates: readonly T[],
  retired: RetiredWindowRange,
  maxTokens: number,
): RetiredSummarySelection<T> => {
  const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0
  const eligible: T[] = []
  let skippedIneligible = 0
  const coveredIds = new Set<NodeId>()

  for (const item of candidates) {
    if (item.nodeIds.length > 0 && item.nodeIds.every((id) => retired.ids.has(id))) {
      eligible.push(item)
      for (const id of item.nodeIds) coveredIds.add(id)
    } else {
      skippedIneligible++
    }
  }

  // Pack from newest to oldest as a contiguous suffix so we never skip an intermediate era to cherry-pick an older one.
  const pickedReversed: T[] = []
  let tokens = 0
  for (let i = eligible.length - 1; i >= 0; i--) {
    const item = eligible[i]
    const cost = Number.isFinite(item.tokens) ? Math.max(0, Math.floor(item.tokens)) : 0
    if (tokens + cost > budget) break
    pickedReversed.push(item)
    tokens += cost
  }

  const items = pickedReversed.reverse()
  const omittedByBudget = eligible.length - items.length

  let uncoveredCount = 0
  let uncoveredFrom: NodeId | undefined
  let uncoveredTo: NodeId | undefined
  for (const n of retired.nodes) {
    if (!coveredIds.has(n.id)) {
      uncoveredCount++
      uncoveredFrom ??= n.id
      uncoveredTo = n.id
    }
  }

  return {
    items,
    tokens,
    maxTokens: budget,
    omittedByBudget,
    skippedIneligible,
    uncoveredCount,
    ...(uncoveredFrom !== undefined && { uncoveredFrom }),
    ...(uncoveredTo !== undefined && { uncoveredTo }),
  }
}
