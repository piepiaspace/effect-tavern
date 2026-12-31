// Story Chronicle (#390): chronological record of retired turns, piggybacking on Worldkeeper.dream.
// Browser-safe: holds pure data types and retired-window projection over `memoryEpoch` without server/provider deps.
import { CHRONICLE_BUDGET_TOKENS } from "../budget.ts"
import type { Boundary } from "../card.ts"
import { memoryEpoch } from "../epoch.ts"
import type { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import { retiredWindowRange, selectRetiredSummaries, type RetiredSummaryItem } from "../retired-window.ts"
import { tokens } from "../tokens.ts"

/** One chronological entry attached to a dream anchor turn (`Turn.chronicle`). */
export interface ChronicleEntry {
  readonly text: string
  readonly turnRefs: readonly NodeId[]
}

/** Pure retired-window projection of a story's chronicle at a path position, shared by Zone 2 rendering, Prompt Tree
 *  preview, and Inspector's read-only view. */
export interface ChronicleProjection {
  /** Entries that enter Zone 2 `<chronicle>`, oldest to newest, bounded by `maxTokens`. */
  readonly entries: readonly ChronicleEntry[]
  /** Estimated tokens of `entries`. */
  readonly tokens: number
  /** Token budget cap applied (`CHRONICLE_BUDGET_TOKENS`). */
  readonly maxTokens: number
  /** Count of earlier eligible (fully retired) entries omitted to stay within `maxTokens`. */
  readonly omittedByBudget: number
  /** Count of retired turns with transcript text that have not yet been covered by a dream pass. */
  readonly undreamtTurns: number
}

interface ChronicleCandidate extends RetiredSummaryItem {
  readonly entry: ChronicleEntry
}

/** Estimated token cost of rendering one chronicle entry into Zone 2 `<chronicle>`. */
export const chronicleEntryTokens = (entry: ChronicleEntry): number => tokens(entry.text)

/** Project the chronicle entries from `memoryPath` whose `turnRefs` have ALL exited `activeWindowIds`, packing the
 *  newest contiguous suffix within `maxTokens` in chronological order. `undreamtIds`: ids of turns with text after
 *  the branch's last `dreamt` mark (inside `memoryPath`), used only for Inspector observability. */
export const projectChronicle = (
  memoryPath: readonly Turn[],
  activeWindowIds: ReadonlySet<NodeId>,
  undreamtIds: ReadonlySet<NodeId>,
  maxTokens: number = CHRONICLE_BUDGET_TOKENS,
): ChronicleProjection => {
  const retired = retiredWindowRange(memoryPath, activeWindowIds)
  if (!retired.nodes.length) {
    return { entries: [], tokens: 0, maxTokens, omittedByBudget: 0, undreamtTurns: 0 }
  }
  const candidates: ChronicleCandidate[] = []
  for (const turn of memoryPath) {
    if (!turn.chronicle?.length) continue
    for (const entry of turn.chronicle) {
      candidates.push({ entry, nodeIds: entry.turnRefs, tokens: chronicleEntryTokens(entry) })
    }
  }
  const selection = selectRetiredSummaries(candidates, retired, maxTokens)
  let undreamtTurns = 0
  for (const node of retired.nodes) {
    if (undreamtIds.has(node.id)) undreamtTurns++
  }
  return {
    entries: selection.items.map((item) => item.entry),
    tokens: selection.tokens,
    maxTokens: selection.maxTokens,
    omittedByBudget: selection.omittedByBudget,
    undreamtTurns,
  }
}

/** Chronicle projection at the end of `path` given where the active verbatim window begins (`windowStart`) and an
 *  optional `opens` boundary for the turn being written after `path`. */
export const chronicleAt = (
  path: readonly Turn[],
  windowStart: number,
  hasText: (t: Turn) => boolean,
  opens?: Boundary,
  maxTokens: number = CHRONICLE_BUDGET_TOKENS,
): ChronicleProjection => {
  const memoryPath = memoryEpoch(path, opens)
  const activeWindowIds = opens !== undefined ? new Set<NodeId>() : new Set(path.slice(windowStart).map((t) => t.id))
  const lastDreamt = memoryPath.findLastIndex((t) => !!t.dreamt)
  const undreamtIds = new Set(
    memoryPath
      .slice(lastDreamt + 1)
      .filter(hasText)
      .map((t) => t.id),
  )
  return projectChronicle(memoryPath, activeWindowIds, undreamtIds, maxTokens)
}
