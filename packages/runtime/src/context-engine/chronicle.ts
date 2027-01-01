// Story Chronicle (#390): chronological record of retired turns, piggybacking on Worldkeeper.dream.
// Browser-safe: holds pure data types and retired-window projection over `memoryEpoch` without server/provider deps.
import { CHRONICLE_BUDGET_TOKENS } from "../budget.ts"
import type { Boundary } from "../card.ts"
import { memoryEpoch } from "../epoch.ts"
import { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import { retiredWindowRange, selectRetiredSummaries, type RetiredSummaryItem } from "../retired-window.ts"
import { tokens } from "../tokens.ts"

/** One chronological entry attached to a dream anchor turn (`Turn.chronicle`). */
export interface ChronicleEntry {
  readonly text: string
  readonly turnRefs: readonly NodeId[]
}

/** Dream orders each entry's references along the branch. Tell entries by the turn they completed, then began,
 *  keeping their original order for equal spans. References outside the branch fall out at window selection. */
export const chronicleOrder = (order: ReadonlyMap<number, number>) => {
  const at = (id: NodeId | undefined) => (id === undefined ? -1 : (order.get(id) ?? -1))
  return (a: ChronicleEntry, b: ChronicleEntry) =>
    at(a.turnRefs.at(-1)) - at(b.turnRefs.at(-1)) || at(a.turnRefs[0]) - at(b.turnRefs[0])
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

/** Estimated token cost of the `<chronicle>` wrapper tag and reference comment. */
export const CHRONICLE_WRAPPER_TOKENS = tokens(
  "<chronicle>\n<!-- Earlier story chronicle before the recent transcript below. Reference only — not a new player line; do not answer it directly. -->\n\n</chronicle>",
)

/** Estimated token cost of rendering one chronicle entry (including separator, and `[turns: #…]` when shown in lookup). */
export const chronicleEntryTokens = (entry: ChronicleEntry, withRefs = false): number =>
  withRefs
    ? tokens(`${entry.text} [turns: ${entry.turnRefs.map((id) => `#${id}`).join(", ")}]\n`)
    : tokens(`${entry.text}\n\n`)

/** Project the chronicle entries from `memoryPath` whose `turnRefs` have ALL exited `activeWindowIds`, packing the
 *  newest contiguous suffix within `maxTokens` in chronological order. `undreamtIds`: ids of turns with text after
 *  the branch's last `dreamt` mark (inside `memoryPath`), used only for Inspector observability. */
export const projectChronicle = (
  memoryPath: readonly Turn[],
  activeWindowIds: ReadonlySet<NodeId>,
  undreamtIds: ReadonlySet<NodeId>,
  maxTokens: number = CHRONICLE_BUDGET_TOKENS,
  options?: { readonly withRefs?: boolean },
): ChronicleProjection => {
  const retired = retiredWindowRange(memoryPath, activeWindowIds)
  if (!retired.nodes.length) {
    return { entries: [], tokens: 0, maxTokens, omittedByBudget: 0, undreamtTurns: 0 }
  }
  const withRefs = options?.withRefs ?? false
  const candidates: ChronicleCandidate[] = []
  const seen = new Set<string>()
  for (const turn of memoryPath) {
    if (!turn.chronicle?.length) continue
    for (const entry of turn.chronicle) {
      const dedupKey = `${entry.turnRefs.join(",")}\0${entry.text}`
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      candidates.push({ entry, nodeIds: entry.turnRefs, tokens: chronicleEntryTokens(entry, withRefs) })
    }
  }
  // A fork can dream an ancestor after its child. Their slices overlap, so order across anchors before packing.
  if (candidates.length > 1) {
    const compare = chronicleOrder(new Map(memoryPath.map((t, i) => [t.id, i])))
    candidates.sort((a, b) => compare(a.entry, b.entry))
  }
  const selection = selectRetiredSummaries(candidates, retired, Math.max(0, maxTokens - CHRONICLE_WRAPPER_TOKENS))
  let undreamtTurns = 0
  for (const node of retired.nodes) {
    if (undreamtIds.has(node.id)) undreamtTurns++
  }
  return {
    entries: selection.items.map((item) => item.entry),
    tokens: selection.items.length ? selection.tokens + CHRONICLE_WRAPPER_TOKENS : 0,
    maxTokens,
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
  options?: { readonly withRefs?: boolean },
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
  return projectChronicle(memoryPath, activeWindowIds, undreamtIds, maxTokens, options)
}

/** Reconstruct the exact chronicle sent on a historical narrate call from its stored trace and messages, so a late
 *  background Dream landing on a parent node after this turn finished never leaks into the old turn's Inspector. */
export const chronicleFromCall = (
  call: {
    readonly msgs: readonly { readonly content: unknown }[]
    readonly trace?: readonly {
      readonly index: number
      readonly subzone?: string
      readonly spans: readonly {
        readonly start: number
        readonly end: number
        readonly kind: string
        readonly source?: { readonly nodeId?: number; readonly nodes?: { readonly from: number; readonly to: number } }
      }[]
    }[]
  },
  ancestorPath: readonly Turn[],
  maxTokens: number = CHRONICLE_BUDGET_TOKENS,
): ChronicleProjection | undefined => {
  const tr = call.trace?.find((t) => t.subzone === "chronicle")
  if (!tr) return undefined
  const raw = call.msgs[tr.index]?.content
  if (typeof raw !== "string") return undefined
  const known = new Map<string, readonly NodeId[]>()
  for (const turn of ancestorPath) {
    for (const entry of turn.chronicle ?? []) {
      if (!known.has(entry.text)) known.set(entry.text, entry.turnRefs)
    }
  }
  const entries: ChronicleEntry[] = []
  let total = 0
  for (const span of tr.spans) {
    if (span.kind !== "history") continue
    const text = raw.slice(span.start, span.end).trim()
    if (!text) continue
    const turnRefs =
      known.get(text) ??
      (span.source?.nodeId !== undefined
        ? [NodeId.make(span.source.nodeId)]
        : span.source?.nodes
          ? [NodeId.make(span.source.nodes.from), NodeId.make(span.source.nodes.to)]
          : [])
    const entry: ChronicleEntry = { text, turnRefs }
    entries.push(entry)
    total += chronicleEntryTokens(entry)
  }
  if (!entries.length) return undefined
  return { entries, tokens: total, maxTokens, omittedByBudget: 0, undreamtTurns: 0 }
}
