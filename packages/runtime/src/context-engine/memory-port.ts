// Pure in-memory StoryContextPort backed by Log.chain for runtime tests and offline `tavern card test`.
import { isTurnInput, textOf, type Turn } from "../journal.ts"
import { turnTold } from "../projection.ts"
import * as Log from "../log.ts"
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

export const createMemoryEvidencePort = (getLog: () => Log.Log<Turn>): StoryEvidencePort => ({
  searchHistory: ({ anchorNodeId, query, limit, cursor, maxBytes }) => {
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

    const allHits: HistorySearchHit[] = []
    // Newest-first along the ancestor chain (matches SQLite adapter ordering)
    for (let i = numbered.length - 1; i >= 0; i--) {
      const { node, turn: turnNo } = numbered[i]
      const hit = matchTerms(
        [
          { kind: "input", text: node.input.text ?? "" },
          { kind: "note", text: node.input.note ?? "" },
          { kind: "reply", text: textOf(node.reply) },
          { kind: "told", text: turnTold(node).join("\n") },
        ],
        terms,
      )
      if (hit) allHits.push({ nodeId: node.id, turn: turnNo, ...hit })
    }

    return packSearchHits(anchorNodeId, allHits, offset, clampLimit(limit), clampMaxBytes(maxBytes))
  },

  readHistoryWindow: ({ anchorNodeId, aroundNodeId, before, after, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, aroundNodeId, turns: [], truncated: false }
    const log = getLog()
    if (!log.nodes.has(anchorNodeId)) return { anchorNodeId, aroundNodeId, turns: [], truncated: false }

    const path = Log.chain(log, anchorNodeId)
    const aroundIdx = path.findIndex((n) => n.id === aroundNodeId)
    if (aroundIdx < 0) return { anchorNodeId, aroundNodeId, turns: [], truncated: false }

    const beforeCount = clampRadius(before)
    const afterCount = clampRadius(after)
    const start = Math.max(0, aroundIdx - beforeCount)
    const end = Math.min(path.length - 1, aroundIdx + afterCount)

    let turn = 0
    const slice: HistoryWindowTurn[] = []
    for (let i = 0; i <= end; i++) {
      const node = path[i]
      if (isTurnInput(node.input)) turn++
      if (i >= start) {
        const told = turnTold(node)
        slice.push({
          nodeId: node.id,
          turn,
          input: node.input.text ?? "",
          ...(node.input.note !== undefined && { note: node.input.note }),
          ...(told.length && { told }),
          prose: textOf(node.reply),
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
    const live = new Set([...getLog().nodes.values()].flatMap(turnNoteHashes))
    return new Map(
      hashes.flatMap((h) => {
        const body = live.has(h) ? bodies.get(h) : undefined
        return body === undefined ? [] : [[h, body] as const]
      }),
    )
  },
})
