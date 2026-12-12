// Read-only branch-isolated episodic evidence port (Plane 0) for off-stage Context Engine.
import type { NodeId } from "../ids.ts"

/** Hard single-response payload ceiling (32 KiB UTF-8) for evidence queries. */
export const MAX_EVIDENCE_BYTES = 32 * 1024
export const DEFAULT_SEARCH_LIMIT = 8
export const MAX_SEARCH_LIMIT = 20
export const DEFAULT_WINDOW_RADIUS = 2
export const MAX_WINDOW_RADIUS = 10

export interface HistorySearchRequest {
  /** Explicit branch anchor node; searches strictly along ancestors(anchorNodeId), never story.head. */
  readonly anchorNodeId: NodeId | null
  readonly query: string
  readonly limit?: number
  /** Opaque cursor bound to `anchorNodeId`; mismatched anchors are rejected. */
  readonly cursor?: string
  /** Optional byte budget, clamped to <= MAX_EVIDENCE_BYTES. */
  readonly maxBytes?: number
}

export interface HistorySearchHit {
  readonly nodeId: NodeId
  readonly turn: number
  readonly kind: "input" | "note" | "reply"
  readonly snippet: string
}

export interface HistorySearchResult {
  readonly anchorNodeId: NodeId | null
  readonly hits: readonly HistorySearchHit[]
  readonly nextCursor?: string
  readonly truncated: boolean
}

export interface HistoryWindowRequest {
  /** Explicit branch anchor node; `aroundNodeId` must lie on ancestors(anchorNodeId). */
  readonly anchorNodeId: NodeId | null
  readonly aroundNodeId: NodeId
  readonly before?: number
  readonly after?: number
  /** Optional byte budget, clamped to <= MAX_EVIDENCE_BYTES. */
  readonly maxBytes?: number
}

export interface HistoryWindowTurn {
  readonly nodeId: NodeId
  readonly turn: number
  readonly input: string
  readonly note?: string
  readonly prose: string
  readonly truncated?: boolean
}

export interface HistoryWindowResult {
  readonly anchorNodeId: NodeId | null
  readonly aroundNodeId: NodeId
  readonly turns: readonly HistoryWindowTurn[]
  readonly truncated: boolean
}

/** Read-only evidence port injected into runtime Context Engine (zero SQL in runtime). */
export interface StoryEvidencePort {
  readonly searchHistory: (req: HistorySearchRequest) => HistorySearchResult
  readonly readHistoryWindow: (req: HistoryWindowRequest) => HistoryWindowResult
}

const encoder = new TextEncoder()

export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength

/** Truncate `text` to fit within `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
export const truncateUtf8 = (
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } => {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 }
  if (utf8Bytes(text) <= maxBytes) return { text, truncated: false }
  const ellipsis = "…"
  const ellipsisBytes = utf8Bytes(ellipsis)
  const target = Math.max(0, maxBytes - ellipsisBytes)
  let bytes = 0
  let end = 0
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + cpBytes > target) break
    bytes += cpBytes
    end = i + step
    i += step
  }
  return { text: `${text.slice(0, end)}${ellipsis}`, truncated: true }
}

/** ASCII case fold matching SQLite's lower() without changing string code-unit length. */
export const foldAscii = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** Extract a bounded snippet around the first occurrence of folded `needle` in `text`. */
export const extractSnippet = (text: string, needle: string, before = 40, after = 120): string => {
  const i = foldAscii(text).indexOf(needle)
  if (i < 0) return text.slice(0, before + after)
  const start = Math.max(0, i - before)
  const end = Math.min(text.length, i + needle.length + after)
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
}

export const clampMaxBytes = (maxBytes?: number): number => {
  if (maxBytes === undefined || !Number.isFinite(maxBytes)) return MAX_EVIDENCE_BYTES
  return Math.max(256, Math.min(MAX_EVIDENCE_BYTES, Math.floor(maxBytes)))
}

export const clampLimit = (limit?: number): number => {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SEARCH_LIMIT
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(limit)))
}

export const clampRadius = (radius?: number): number => {
  if (radius === undefined || !Number.isFinite(radius)) return DEFAULT_WINDOW_RADIUS
  return Math.max(0, Math.min(MAX_WINDOW_RADIUS, Math.floor(radius)))
}

export const encodeEvidenceCursor = (anchorNodeId: NodeId, offset: number): string => `e1:${anchorNodeId}:${offset}`

export const decodeEvidenceCursor = (cursor: string | undefined, anchorNodeId: NodeId): number => {
  if (cursor === undefined) return 0
  const m = /^e1:(\d+):(\d+)$/.exec(cursor)
  if (!m) throw new Error(`invalid evidence cursor: ${cursor}`)
  const cursorAnchor = Number(m[1])
  const offset = Number(m[2])
  if (!Number.isSafeInteger(cursorAnchor) || !Number.isSafeInteger(offset))
    throw new Error(`invalid evidence cursor: ${cursor}`)
  if (cursorAnchor !== anchorNodeId)
    throw new Error(`evidence cursor anchor mismatch: expected ${anchorNodeId}, got ${cursorAnchor}`)
  return offset
}

/** Pack search hits within `limit` and `maxBytes`, returning `nextCursor` when more remain. */
export const packSearchHits = (
  anchorNodeId: NodeId,
  allHits: readonly HistorySearchHit[],
  offset: number,
  limit: number,
  maxBytes: number,
): HistorySearchResult => {
  const hits: HistorySearchHit[] = []
  let usedBytes = 64 // JSON envelope overhead
  let consumed = 0
  let truncated = false

  for (let i = offset; i < allHits.length && hits.length < limit; i++) {
    const raw = allHits[i]
    const remaining = maxBytes - usedBytes
    if (remaining <= 64) {
      truncated = true
      break
    }
    const baseBytes = 48 + String(raw.nodeId).length + String(raw.turn).length + raw.kind.length
    const snippetBudget = Math.max(32, remaining - baseBytes)
    const clipped = truncateUtf8(raw.snippet, snippetBudget)
    const hit: HistorySearchHit = clipped.truncated ? { ...raw, snippet: clipped.text } : raw
    const hitBytes = utf8Bytes(JSON.stringify(hit)) + 1
    if (hits.length > 0 && usedBytes + hitBytes > maxBytes) {
      truncated = true
      break
    }
    hits.push(hit)
    usedBytes += hitBytes
    consumed++
    if (clipped.truncated) {
      truncated = true
      break
    }
  }

  const nextOffset = offset + consumed
  const hasMore = nextOffset < allHits.length
  return {
    anchorNodeId,
    hits,
    ...(hasMore && { nextCursor: encodeEvidenceCursor(anchorNodeId, nextOffset) }),
    truncated: truncated || hasMore,
  }
}

/** Pack a chronological window of turns within `maxBytes`, placing `aroundNodeId` first then expanding symmetrically. */
export const packWindowTurns = (
  anchorNodeId: NodeId,
  aroundNodeId: NodeId,
  slice: readonly HistoryWindowTurn[],
  maxBytes: number,
): HistoryWindowResult => {
  if (!slice.length) return { anchorNodeId, aroundNodeId, turns: [], truncated: false }
  const centerIdx = Math.max(
    0,
    slice.findIndex((t) => t.nodeId === aroundNodeId),
  )
  // Expansion order: center, then alternating left/right around center
  const order: number[] = [centerIdx]
  for (let d = 1; centerIdx - d >= 0 || centerIdx + d < slice.length; d++) {
    if (centerIdx - d >= 0) order.push(centerIdx - d)
    if (centerIdx + d < slice.length) order.push(centerIdx + d)
  }

  const chosen = new Map<number, HistoryWindowTurn>()
  let usedBytes = 96 // JSON envelope overhead
  let truncated = false

  for (const idx of order) {
    const raw = slice[idx]
    const rawBytes = utf8Bytes(JSON.stringify(raw)) + 1
    if (usedBytes + rawBytes <= maxBytes) {
      chosen.set(idx, raw)
      usedBytes += rawBytes
      continue
    }
    truncated = true
    if (chosen.size === 0) {
      // Center turn alone exceeds maxBytes: trim prose/input to guarantee the target anchor is returned
      const remaining = Math.max(128, maxBytes - usedBytes)
      const fixedBytes =
        72 +
        String(raw.nodeId).length +
        String(raw.turn).length +
        utf8Bytes(raw.input) +
        (raw.note ? utf8Bytes(raw.note) : 0)
      const proseBudget = Math.max(0, remaining - fixedBytes)
      if (proseBudget > 0) {
        chosen.set(idx, { ...raw, prose: truncateUtf8(raw.prose, proseBudget).text, truncated: true })
      } else {
        const half = Math.max(32, Math.floor((remaining - 72) / 2))
        chosen.set(idx, {
          nodeId: raw.nodeId,
          turn: raw.turn,
          input: truncateUtf8(raw.input, half).text,
          ...(raw.note ? { note: truncateUtf8(raw.note, 64).text } : {}),
          prose: truncateUtf8(raw.prose, half).text,
          truncated: true,
        })
      }
      break
    }
  }

  const turns = [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t)
  return { anchorNodeId, aroundNodeId, turns, truncated }
}
