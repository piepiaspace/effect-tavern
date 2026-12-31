// Read-only branch-isolated episodic evidence port (Plane 0) for off-stage Context Engine.
import type { NodeId } from "../ids.ts"
import { utf8Bytes } from "../prompt-input.ts"
import type { ObjectId } from "../storage.ts"

/** Hard single-response payload ceiling (32 KiB UTF-8) for evidence queries. */
export const MAX_EVIDENCE_BYTES = 32 * 1024
export const DEFAULT_SEARCH_LIMIT = 8
export const MAX_SEARCH_LIMIT = 20
export const DEFAULT_WINDOW_RADIUS = 2
export const MAX_WINDOW_RADIUS = 10

export interface HistorySearchRequest {
  /** Explicit branch anchor node; searches strictly along ancestors(anchorNodeId), never story.head. */
  readonly anchorNodeId: NodeId | null
  /** The oldest turn that may be read (ids grow along a branch), none: the branch's first. What stands before it is
   *  passed over before anything is matched, counted or cut to `maxBytes`, so the answer never tells it was there. */
  readonly fromNodeId?: NodeId
  /** Whitespace-separated terms (a "quoted phrase" is one term); a node matches when it holds every term. */
  readonly query: string
  readonly limit?: number
  /** Opaque cursor bound to `anchorNodeId`; mismatched anchors are rejected. */
  readonly cursor?: string
  /** Optional byte budget, clamped to <= MAX_EVIDENCE_BYTES. */
  readonly maxBytes?: number
  /** Ancestor nodeIds to exclude before matching and paging (e.g. active window turns when `outsideWindowOnly`). */
  readonly excludeNodeIds?: readonly NodeId[]
  /** Exclude off-stage player notes (`note`) from matching and hits (e.g. Dream). */
  readonly excludePlayerNotes?: boolean
}

export interface HistorySearchHit {
  readonly nodeId: NodeId
  readonly turn: number
  /** The field the snippet is from, as history.ts `historyOf` reads the node: the player's line and the note (only
   *  where it was narrated), the prose, or what the turn told, so a step with no prose is found by what happened in it. */
  readonly kind: "input" | "note" | "reply" | "told"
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
  /** The oldest turn that may be read, as a search's. */
  readonly fromNodeId?: NodeId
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
  /** What the world told on the turn in its creator's words, as the model transcript carries it (projection.ts): read
   *  before the prose, or alone when a step wrote none. */
  readonly told?: readonly string[]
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

/** What a story keeps outside its turns: the evidence, and the bodies its notes (notes.ts) and its lines' attachments
 *  (attachment-cas.ts) name. Bodies are written with the node that names them, in the store's one write (session.ts
 *  `Filed`), so nothing ever points at a missing one. */
export interface StoryContextPort extends StoryEvidencePort {
  /** The bodies of this story's notes and attachments by hash; one no live node names is absent. */
  readonly readNoteBodies: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>
}

export { utf8Bytes }

export const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value))

const utf8Cost = (cp: number): number => (cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4)
/** A code point's bytes inside a JSON string: the short escapes cost 2, other controls and lone surrogates 6. */
const jsonCost = (cp: number): number => {
  if (cp === 0x22 || cp === 0x5c || (cp >= 0x08 && cp <= 0x0d && cp !== 0x0b)) return 2
  return cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff) ? 6 : utf8Cost(cp)
}

/** End offset for a page starting on a character boundary. Scan only the bytes the page can hold. */
export const utf8End = (text: string, from: number, maxBytes: number, as: "utf8" | "json" = "utf8") => {
  const cost = as === "utf8" ? utf8Cost : jsonCost
  let end = from
  let bytes = 0
  while (end < text.length) {
    const cp = text.codePointAt(end)!
    bytes += cost(cp)
    if (bytes > maxBytes) break
    end += cp > 0xffff ? 2 : 1
  }
  return end
}

/** Truncate `text` to fit within `maxBytes` without splitting surrogate pairs, counted as UTF-8 or as a JSON string. */
export const truncateUtf8 = (
  text: string,
  maxBytes: number,
  as: "utf8" | "json" = "utf8",
): { readonly text: string; readonly truncated: boolean } => {
  if (utf8End(text, 0, maxBytes, as) === text.length) return { text, truncated: false }
  const end = utf8End(text, 0, maxBytes - 3, as)
  return { text: maxBytes < 3 ? "" : text.slice(0, end) + "…", truncated: true }
}

/** ASCII case folded, exactly what SQLite's lower() does: the query and the text fold the same way on both sides,
 *  and a fold never changes a string's length (JS's toLowerCase can: İ becomes two code units), so an index found
 *  in the folded text is an index in the text. */
export const foldAscii = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** A window of `text` around the first folded `needle`, with ellipses where cut. `before` and `after` count code
 *  points, as SQLite's substr does, so neither side splits a surrogate pair. */
export const extractSnippet = (text: string, needle: string, before = 40, after = 120): string => {
  const at = Math.max(0, foldAscii(text).indexOf(needle))
  return snippetAt(text, at, Math.min(text.length, at + needle.length), before, after)
}

/** The match [at, end) with up to `before` and `after` code points of context. */
export const snippetAt = (text: string, at: number, end: number, before: number, after: number) => {
  // one unit past the widest window: a pair cut at that edge is never among the code points kept
  const head =
    before === 0
      ? ""
      : Array.from(text.slice(Math.max(0, at - 2 * before - 1), at))
          .slice(-before)
          .join("")
  const tail = Array.from(text.slice(end, end + 2 * after + 1))
    .slice(0, after)
    .join("")
  return `${head.length < at ? "…" : ""}${head}${text.slice(at, end)}${tail}${end + tail.length < text.length ? "…" : ""}`
}

/** A query's distinct folded terms in the order written: a "quoted phrase" whole, the rest split on whitespace.
 *  NUL separates too: neither FTS5 nor json_each carries one. */
export const searchTerms = (query: string): string[] => {
  const terms = new Set<string>()
  const folded = foldAscii(query).replaceAll("\0", " ")
  for (const [word, phrase] of folded.matchAll(/"([^"]+)"|\S+/g)) {
    const term = (phrase ?? word).trim()
    if (term) terms.add(term)
  }
  return [...terms]
}

/** Whether folded text holds every one of `terms`. */
export const matchesTerms = (folded: string, terms: readonly string[]): boolean =>
  terms.every((t) => folded.includes(t))

/** Where a node answers `terms`: each term must be in one of its fields. The snippet comes from the first field that
 *  holds them all, else the first that holds any, around that field's first term in query order. */
export const matchTerms = (
  fields: readonly { readonly kind: HistorySearchHit["kind"]; readonly text: string }[],
  terms: readonly string[],
): Pick<HistorySearchHit, "kind" | "snippet"> | undefined => {
  const held = fields.flatMap((f) => {
    const folded = foldAscii(f.text)
    const own = terms.filter((t) => folded.includes(t))
    return own.length ? [{ ...f, own }] : []
  })
  if (!terms.every((t) => held.some((f) => f.own.includes(t)))) return undefined
  const at = held.find((f) => f.own.length === terms.length) ?? held[0]
  return at && { kind: at.kind, snippet: extractSnippet(at.text, at.own[0]) }
}

/** A whole number inside [least, most]; `otherwise` for one not given. */
const within =
  (least: number, most: number, otherwise: number) =>
  (n: number = otherwise): number =>
    Number.isFinite(n) ? Math.max(least, Math.min(most, Math.floor(n))) : otherwise
export const clampMaxBytes = within(256, MAX_EVIDENCE_BYTES, MAX_EVIDENCE_BYTES)
export const clampLimit = within(1, MAX_SEARCH_LIMIT, DEFAULT_SEARCH_LIMIT)
export const clampRadius = within(0, MAX_WINDOW_RADIUS, DEFAULT_WINDOW_RADIUS)

export const encodeEvidenceCursor = (anchorNodeId: NodeId, offset: number): string => `e1:${anchorNodeId}:${offset}`

export const decodeEvidenceCursor = (cursor: string | undefined, anchorNodeId: NodeId): number => {
  if (cursor === undefined) return 0
  const [anchor, offset] = /^e1:(\d+):(\d+)$/.exec(cursor)?.slice(1).map(Number) ?? []
  if (!Number.isSafeInteger(anchor) || !Number.isSafeInteger(offset))
    throw new Error(`invalid evidence cursor: ${cursor}`)
  if (anchor !== anchorNodeId)
    throw new Error(`evidence cursor anchor mismatch: expected ${anchorNodeId}, got ${anchor}`)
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
    const hitBytes = jsonBytes(hit) + 1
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

/** The lines that fit `maxBytes` as JSON, the one that crosses it cut. */
const clipLines = (lines: readonly string[], maxBytes: number): string[] => {
  const kept: string[] = []
  let room = maxBytes
  for (const line of lines) {
    const own = room - 3 // its quotes and comma
    const cut = truncateUtf8(line, own, "json")
    if (own > 0 && cut.text) kept.push(cut.text)
    if (cut.truncated) break
    room -= jsonBytes(line) + 1
  }
  return kept
}

/** A turn too large for `maxBytes` on its own, cut to fit: the note keeps at most a quarter of the room, what the world
 *  told a third of the rest (or what the others leave), then the input and the prose share what remains evenly, each
 *  taking what the other leaves. */
export const clipTurn = (raw: HistoryWindowTurn, maxBytes: number): HistoryWindowTurn => {
  const { note, told = [] } = raw
  const size = (text: string) => jsonBytes(text) - 2
  const clip = (text: string, bytes: number) => truncateUtf8(text, bytes, "json").text
  const shell = {
    ...raw,
    input: "",
    ...(note !== undefined && { note: "" }),
    ...(told.length && { told: [] }),
    prose: "",
    truncated: true,
  }
  const room = Math.max(0, maxBytes - jsonBytes(shell) - 1)
  const noteRoom = note === undefined ? 0 : Math.min(size(note), Math.floor(room / 4))
  const unnoted = room - noteRoom
  const toldSize = told.length ? jsonBytes(told) : 0
  const toldRoom = Math.min(toldSize, Math.max(Math.floor(unnoted / 3), unnoted - size(raw.input) - size(raw.prose)))
  const rest = unnoted - toldRoom
  const inputRoom = Math.min(size(raw.input), Math.max(Math.floor(rest / 2), rest - size(raw.prose)))
  return {
    ...shell,
    input: clip(raw.input, inputRoom),
    ...(note !== undefined && { note: clip(note, noteRoom) }),
    ...(told.length && { told: clipLines(told, toldRoom) }),
    prose: clip(raw.prose, rest - inputRoom),
  }
}

/** The newest turns of a chronological `slice` that fit `maxBytes`, oldest first. The newest is always there, cut and
 *  marked `truncated` when it alone is too large; an older one that does not fit ends the list. */
export const packRecentTurns = (
  slice: readonly HistoryWindowTurn[],
  maxBytes = MAX_EVIDENCE_BYTES,
): HistoryWindowTurn[] => {
  const turns: HistoryWindowTurn[] = []
  let usedBytes = 2 // the array's brackets
  for (const raw of slice.toReversed()) {
    const rawBytes = jsonBytes(raw) + 1
    if (usedBytes + rawBytes > maxBytes) {
      if (!turns.length) turns.push(clipTurn(raw, maxBytes - usedBytes))
      break
    }
    turns.push(raw)
    usedBytes += rawBytes
  }
  return turns.reverse()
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
    const rawBytes = jsonBytes(raw) + 1
    if (usedBytes + rawBytes <= maxBytes) {
      chosen.set(idx, raw)
      usedBytes += rawBytes
      continue
    }
    truncated = true
    if (chosen.size === 0) {
      // Center turn alone exceeds maxBytes: trim it to guarantee the target anchor is returned
      chosen.set(idx, clipTurn(raw, maxBytes - usedBytes))
      break
    }
  }

  const turns = [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t)
  return { anchorNodeId, aroundNodeId, turns, truncated }
}
