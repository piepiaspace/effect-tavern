import type { TimelineNode } from "../projection.ts"
import type { Revision } from "../revision.ts"
import type { CommittedTurnView, HistoryDelta } from "./protocol.ts"
import type { ViewHistory } from "./schema.ts"
// A view's history (FrontendSnapshot.history): the committed line, read once in a window and kept from then on by what
// changed. Any host (the client, the CLI, an SDK host) keeps a view's history with these: `readerLine` reads the line
// from the log's path, `historyWindow` cuts the first snapshot's, `historyDelta` says what changed since what the view
// holds, and `foldHistory` is the view's side of it (the prelude's `tavern.foldHistory` is the same fold).

/** A turn's versions as a host knows them: the committed turns under its parent, oldest first, itself among them. */
export type SiblingsOf = (n: TimelineNode) => readonly number[]

/** A node as a committed turn, at its floor on the line; `siblings`, unsaid, is the turn alone. */
export const committedTurn = (
  n: TimelineNode,
  number: number,
  siblings: readonly number[] = [n.id],
): CommittedTurnView => ({
  id: n.id,
  parentId: n.parent,
  number,
  siblings,
  ...(n.heading !== undefined && { heading: n.heading }),
  input: { text: n.input?.text ?? "", ...(n.input?.note ? { note: n.input.note } : {}) },
  prose: n.prose,
  proseStatus: n.proseStatus === "pending" ? "failed" : n.proseStatus,
  theaters: n.theater,
  told: n.told ?? [],
  events: n.events ?? [],
  sources: n.sources ?? [],
  ...(n.over && { over: n.over }),
})

const memo = new WeakMap<TimelineNode, Map<string, CommittedTurnView>>()
/** The same node at the same floor among the same versions is the same object, so a host compares entries by reference
 *  first. */
const committedOf = (n: TimelineNode, number: number, siblings: readonly number[] | undefined): CommittedTurnView => {
  let at = memo.get(n)
  if (!at) memo.set(n, (at = new Map()))
  const key = `${number}:${siblings?.join(",") ?? ""}`
  let hit = at.get(key)
  if (!hit) at.set(key, (hit = committedTurn(n, number, siblings)))
  return hit
}

/** The path root → head as a reader is shown it: every committed turn at its floor, and the node a run wrote pending at
 *  the head apart (`pending`), never on the line: its turn is the draft's until it settles, and the line ends at its
 *  parent meanwhile. */
export const readerLine = (
  path: readonly TimelineNode[],
  siblingsOf?: SiblingsOf,
): { readonly line: readonly CommittedTurnView[]; readonly pending?: TimelineNode } => {
  const last = path.at(-1)
  const pending = last?.proseStatus === "pending" ? last : undefined
  const settled = pending ? path.slice(0, -1) : path
  return { line: settled.map((n, i) => committedOf(n, i + 1, siblingsOf?.(n))), ...(pending && { pending }) }
}

/** The first snapshot's history: the last `window` turns of the line, or all of it. */
export const historyWindow = <T>(line: readonly T[], window: ViewHistory): readonly T[] =>
  window === "all" || line.length <= window ? line : line.slice(-window)

const keys = new WeakMap<CommittedTurnView, string>()
const keyOf = (e: CommittedTurnView): string => {
  let k = keys.get(e)
  if (k === undefined) keys.set(e, (k = JSON.stringify(e)))
  return k
}
const same = (a: CommittedTurnView, b: CommittedTurnView) => a === b || keyOf(a) === keyOf(b)

/** What changed on the line since a view was given `held` (at revision `from`): what it holds that is still on the line,
 *  in order from its first entry, stands (amended where its content moved), the rest of what it holds is dropped, and
 *  the line after the last one standing is added. None when that cannot be said from what it holds (it holds nothing,
 *  or its first entry is no longer on the line: a checkout to another thread): the host sends its window afresh. An
 *  empty delta is no change. */
export const historyDelta = (
  held: readonly CommittedTurnView[],
  line: readonly CommittedTurnView[],
  from: Revision,
  to: Revision,
): HistoryDelta | undefined => {
  const first = held[0]
  if (!first) return line.length ? undefined : { from, to, dropped: [], amended: [], added: [] }
  const start = line.findIndex((e) => e.id === first.id)
  if (start < 0) return undefined
  let k = 0
  const amended: CommittedTurnView[] = []
  for (; k < held.length && start + k < line.length && held[k].id === line[start + k].id; k++)
    if (!same(held[k], line[start + k])) amended.push(line[start + k])
  return { from, to, dropped: held.slice(k).map((e) => e.id), amended, added: line.slice(start + k) }
}

export const isEmptyDelta = (d: HistoryDelta): boolean => !d.dropped.length && !d.amended.length && !d.added.length

/** A delta folded into the history it was taken from. */
export const foldHistory = <T extends { readonly id: number }>(
  list: readonly T[],
  delta: { readonly dropped: readonly number[]; readonly amended: readonly T[]; readonly added: readonly T[] },
): readonly T[] => {
  const dropped = new Set(delta.dropped)
  const amended = new Map(delta.amended.map((e) => [e.id, e]))
  return [...list.filter((e) => !dropped.has(e.id)).map((e) => amended.get(e.id) ?? e), ...delta.added]
}
