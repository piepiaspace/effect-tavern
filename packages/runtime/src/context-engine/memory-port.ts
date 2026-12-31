// Pure in-memory StoryContextPort backed by Log.chain for runtime tests and offline `tavern card test`.
import { historyOf } from "../history.ts"
import { NodeId } from "../ids.ts"
import { isTurnInput, type Turn } from "../journal.ts"
import * as Log from "../log.ts"
import { attachmentHashes } from "../prompt-input.ts"
import type { ObjectId } from "../storage.ts"
import {
  clampLimit,
  clampMaxBytes,
  clampRadius,
  decodeEvidenceCursor,
  matchTerms,
  packSearchHits,
  packWindowTurns,
  searchTerms,
  type HistorySearchHit,
  type HistoryWindowTurn,
  type StoryContextPort,
  type StoryEvidencePort,
} from "./evidence.ts"
import { turnNoteHashes } from "./notes.ts"

/** Before any turn. */
const FIRST = NodeId.make(0)

export const createMemoryEvidencePort = (getLog: () => Log.Log<Turn>): StoryEvidencePort => ({
  searchHistory: ({
    anchorNodeId,
    fromNodeId = FIRST,
    excludeNodeIds,
    excludePlayerNotes,
    query,
    limit,
    cursor,
    maxBytes,
  }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, hits: [], truncated: false }
    const offset = decodeEvidenceCursor(cursor, anchorNodeId)
    const terms = searchTerms(query)
    if (!terms.length) return { anchorNodeId, hits: [], truncated: false }
    const log = getLog()
    if (!log.nodes.has(anchorNodeId)) return { anchorNodeId, hits: [], truncated: false }

    const path = Log.chain(log, anchorNodeId)
    const numbered: { readonly node: Turn; readonly turn: number }[] = []
    let turn = 0
    for (const node of path) {
      if (isTurnInput(node.input)) turn++
      numbered.push({ node, turn })
    }

    const excluded = new Set(excludeNodeIds)

    const allHits: HistorySearchHit[] = []
    // Newest-first along the ancestor chain (matches SQLite adapter ordering)
    for (let i = numbered.length - 1; i >= 0; i--) {
      const { node, turn: turnNo } = numbered[i]
      if (node.id < fromNodeId) break
      if (excluded.has(node.id)) continue
      const h = historyOf(node)
      const hit = matchTerms(
        [
          { kind: "input", text: h.input },
          ...(excludePlayerNotes ? [] : [{ kind: "note" as const, text: h.note ?? "" }]),
          { kind: "reply", text: h.prose },
          { kind: "told", text: h.told.join("\n") },
        ],
        terms,
      )
      if (hit) allHits.push({ nodeId: node.id, turn: turnNo, ...hit })
    }

    return packSearchHits(anchorNodeId, allHits, offset, clampLimit(limit), clampMaxBytes(maxBytes))
  },

  readHistoryWindow: ({ anchorNodeId, fromNodeId = FIRST, aroundNodeId, before, after, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, aroundNodeId, turns: [], truncated: false }
    const log = getLog()
    if (!log.nodes.has(anchorNodeId)) return { anchorNodeId, aroundNodeId, turns: [], truncated: false }

    const path = Log.chain(log, anchorNodeId)
    const aroundIdx = path.findIndex((n) => n.id === aroundNodeId)
    if (aroundIdx < 0 || aroundNodeId < fromNodeId) return { anchorNodeId, aroundNodeId, turns: [], truncated: false }

    const beforeCount = clampRadius(before)
    const afterCount = clampRadius(after)
    const start = Math.max(0, aroundIdx - beforeCount)
    const end = Math.min(path.length - 1, aroundIdx + afterCount)

    let turn = 0
    const slice: HistoryWindowTurn[] = []
    for (let i = 0; i <= end; i++) {
      const node = path[i]
      if (isTurnInput(node.input)) turn++
      if (i >= start && node.id >= fromNodeId) {
        const { input, note, told, prose } = historyOf(node)
        slice.push({
          nodeId: node.id,
          turn,
          input,
          ...(note !== undefined && { note }),
          ...(told.length && { told }),
          prose,
        })
      }
    }

    return packWindowTurns(anchorNodeId, aroundNodeId, slice, clampMaxBytes(maxBytes))
  },
})

/** `bodies`: what the story's writes have filed (session.ts). Like the stored one, it answers only for live nodes. */
export const createMemoryContextPort = (
  getLog: () => Log.Log<Turn>,
  bodies: ReadonlyMap<ObjectId, string>,
): StoryContextPort => ({
  ...createMemoryEvidencePort(getLog),
  readNoteBodies: (hashes) => {
    const live = new Set(
      [...getLog().nodes.values()].flatMap((n) => [...turnNoteHashes(n), ...attachmentHashes(n.input)]),
    )
    return new Map(hashes.flatMap((h) => (live.has(h) && bodies.has(h) ? [[h, bodies.get(h)!] as const] : [])))
  },
})
