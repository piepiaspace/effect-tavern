// Pure in-memory StoryEvidencePort backed by Log.chain for runtime tests and offline `tavern card test`.
import { textOf, type Turn } from "../journal.ts"
import * as Log from "../log.ts"
import {
  clampLimit,
  clampMaxBytes,
  clampRadius,
  decodeEvidenceCursor,
  extractSnippet,
  foldAscii,
  packSearchHits,
  packWindowTurns,
  type HistorySearchHit,
  type HistoryWindowTurn,
  type StoryEvidencePort,
} from "./evidence.ts"

const isTurnInput = (input: Turn["input"]): boolean =>
  input.text !== "" || input.note !== undefined || (input.invoke !== undefined && input.invoke.length > 0)

export const createMemoryEvidencePort = (getLog: () => Log.Log<Turn>): StoryEvidencePort => ({
  searchHistory: ({ anchorNodeId, query, limit, cursor, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, hits: [], truncated: false }
    const offset = decodeEvidenceCursor(cursor, anchorNodeId)
    const needle = foldAscii(query.trim())
    if (!needle) return { anchorNodeId, hits: [], truncated: false }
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
      const input = node.input.text ?? ""
      const note = node.input.note ?? ""
      const prose = textOf(node.reply)
      if (foldAscii(input).includes(needle)) {
        allHits.push({ nodeId: node.id, turn: turnNo, kind: "input", snippet: extractSnippet(input, needle) })
      } else if (foldAscii(note).includes(needle)) {
        allHits.push({ nodeId: node.id, turn: turnNo, kind: "note", snippet: extractSnippet(note, needle) })
      } else if (foldAscii(prose).includes(needle)) {
        allHits.push({ nodeId: node.id, turn: turnNo, kind: "reply", snippet: extractSnippet(prose, needle) })
      }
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
        slice.push({
          nodeId: node.id,
          turn,
          input: node.input.text ?? "",
          ...(node.input.note !== undefined && { note: node.input.note }),
          prose: textOf(node.reply),
        })
      }
    }

    return packWindowTurns(anchorNodeId, aroundNodeId, slice, clampMaxBytes(maxBytes))
  },
})
