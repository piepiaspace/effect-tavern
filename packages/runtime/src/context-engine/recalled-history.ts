// The turns a lookup hands the narrator word for word (#390): which of a branch may be, and how they read. A node keeps
// only their ids (`Turn.recalledHistory`): the words are the log's, read again wherever they are shown, so what the
// narrator reads and what the inspector shows are the same passages.
import type { CapabilityPack } from "../agents/definition.ts"
import type { Boundary } from "../card.ts"
import { memoryEpoch } from "../epoch.ts"
import { historyOf } from "../history.ts"
import type { NodeId } from "../ids.ts"
import { isTurnInput, type Turn } from "../journal.ts"
import { turnTranscript } from "../projection.ts"
import { clipTurn, jsonBytes, type HistoryWindowTurn } from "./evidence.ts"

/** The most those turns take in the prompt together, in UTF-8 bytes, their tags included. */
export const MAX_RECALLED_HISTORY_BYTES = 12 * 1024
/** Room left for the block's own tag and comment, and for each turn's. */
const BLOCK_BYTES = 512
const TURN_BYTES = 192

/** A turn as it reads in the story: the player's line, what the world told, the prose. Never the player's note to the
 *  narrator, which was no part of it. */
export type RecalledTurn = Omit<HistoryWindowTurn, "note">

/** Where a turn about to be written stands: the branch it follows, the boundary it opens on, and the turns its narrator
 *  reads word for word. */
interface Standing {
  readonly path: readonly Turn[]
  readonly boundary: Boundary | undefined
  readonly activeWindowIds?: ReadonlySet<NodeId>
}
/** The turns the narrator reads word for word; with no window given, all of `path`, or none past a boundary. */
export const windowOf = ({ path, boundary, activeWindowIds }: Standing): ReadonlySet<NodeId> =>
  activeWindowIds ?? new Set(boundary ? [] : path.map((t) => t.id))

/** What a lookup may hand over: the turns the story still remembers that hold any text and have left that window. */
export const retiredTurns = (at: Standing): ReadonlySet<NodeId> => {
  const shown = windowOf(at)
  const left = memoryEpoch(at.path, at.boundary).filter((t) => !shown.has(t.id) && turnTranscript(t).length > 0)
  return new Set(left.map((t) => t.id))
}

/** Whether a loop with `capabilities` is asked for any of them: only one that can read the history finds them. */
export const readsHistory = (capabilities: ReadonlySet<CapabilityPack>, retired: ReadonlySet<NodeId>) =>
  capabilities.has("history") && retired.size > 0

/** The turns `refs` names on `path`, oldest first, within `MAX_RECALLED_HISTORY_BYTES`. When they do not all fit, the
 *  short ones stay whole and the long ones are cut to an even share, each marked `truncated`. */
export const recalledTurns = (path: readonly Turn[], refs: readonly NodeId[] | undefined): readonly RecalledTurn[] => {
  if (!refs?.length) return []
  const named = new Set(refs)
  const found: { readonly turn: RecalledTurn; readonly bytes: number }[] = []
  let count = 0
  for (const node of path) {
    if (isTurnInput(node.input)) count++
    if (!named.has(node.id)) continue
    const { input, told, prose } = historyOf(node)
    const turn = { nodeId: node.id, turn: count, input, ...(told.length && { told }), prose }
    found.push({ turn, bytes: jsonBytes(turn) + TURN_BYTES })
  }
  let room = MAX_RECALLED_HISTORY_BYTES - BLOCK_BYTES
  const fits = new Map<NodeId, RecalledTurn>()
  for (const [i, { turn, bytes }] of found.toSorted((a, b) => a.bytes - b.bytes).entries()) {
    const share = Math.floor(room / (found.length - i))
    fits.set(turn.nodeId, bytes <= share ? turn : clipTurn(turn, share - TURN_BYTES))
    room -= Math.min(bytes, share)
  }
  return found.map(({ turn }) => fits.get(turn.nodeId)!)
}
