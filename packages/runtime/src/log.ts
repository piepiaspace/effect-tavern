import type { NodeId } from "./ids.ts"
// The log tree, self-contained: nodes with a parent, siblings under one parent as the versions of a turn, a root's
// subtree as a thread, and one head (a leaf, or null: an empty line awaiting the first input) as the only "where we
// are". A Log is a value; the writes decide a Change and `apply` is the only mutation, so a replica that applies every
// Change in order equals the authority by construction. A new id is one past every id ever handed out (`next`, kept
// in the snapshot), so a child's id is greater than its parent's and the greatest id in any subtree is a leaf: that
// one rule is "newest"; and an id never comes back after a drop, so anything keyed by ids (a summary cached by range)
// can never name a node it did not mean. No imports: the runtime, the server and the client all use this file, and it knows none of them.
export type Id = NodeId
// Zero and one past a validated node ID are the only allocations; dropping a node only chooses an existing ID.
function nextId(value: number): NodeId {
  // oxlint-disable-next-line tavern/no-id-assertion -- caller takes the maximum of nonnegative integer allocations.
  return value as NodeId
}
export interface Noded {
  readonly id: Id
  readonly parent: Id | null
}
export interface Log<T extends Noded> {
  readonly nodes: ReadonlyMap<Id, T>
  readonly head: Id | null
  readonly next: Id // the next id to hand out: one past every id ever present
}
/** The plain form: what a store keeps and the wire carries. */
export interface Snapshot<T> {
  readonly nodes: readonly T[]
  readonly head: Id | null
  readonly next?: Id // absent in a snapshot written before ids were kept: one past the greatest present
}
/** One write as data: one or more nodes land (new, or amended in place), the dropped leave, head is set. */
export interface Change<T> {
  readonly node?: T
  readonly nodes?: readonly T[]
  readonly dropped?: readonly Id[]
  readonly head: Id | null
}
/** Persistence at the log's seam: `read` the whole once, then `write` each Change as it is committed (an append for a
 *  row store; a snapshot store writes `log` whole and ignores the change). `log` is the log after the change: a row
 *  store keeps its `head` and `next` beside the nodes, so an id never comes back after a drop. `meta` is what the
 *  holder's owner files beside the change, in the same write (the runtime: the model calls a node owns); this file
 *  never reads it. A change with no node and head where it is, the shape of a checkout to head, carries meta alone.
 *  A store that keeps no meta takes any (`unknown`), so it stands wherever a store is asked for. */
export interface Store<T extends Noded, M = unknown> {
  read: () => Snapshot<T> | undefined
  write: (c: Change<T>, log: Log<T>, meta?: M) => void
}
/** A write decided and not yet committed: the log after it, and the Change. */
export type Written<T extends Noded> = [Log<T>, Change<T>]

export const of = <T extends Noded>(s?: Snapshot<T>): Log<T> => {
  const nodes = new Map<Id, T>()
  let maxNext = s?.next ?? 0
  if (s?.nodes) {
    for (const n of s.nodes) {
      nodes.set(n.id, n)
      if (n.id + 1 > maxNext) maxNext = n.id + 1
    }
  }
  return {
    nodes,
    head: s?.head ?? null,
    next: nextId(maxNext),
  }
}
export const snapshot = <T extends Noded>(log: Log<T>): Snapshot<T> => ({
  nodes: [...log.nodes.values()],
  head: log.head,
  next: log.next,
})

// ───────── Reads: pure, every list in id order; an unknown id throws `no node N` (a caller's bug, never a state) ─────────
const missing = (id: Id) => new Error(`no node ${id}`)
export const get = <T extends Noded>(log: Log<T>, id: Id): T => {
  const n = log.nodes.get(id)
  if (!n) throw missing(id)
  return n
}

const childrenIndexCache = new WeakMap<ReadonlyMap<Id, Noded>, ReadonlyMap<Id | null, readonly Noded[]>>()
const childrenIndex = <T extends Noded>(log: Log<T>): ReadonlyMap<Id | null, readonly T[]> => {
  let idx = childrenIndexCache.get(log.nodes)
  if (!idx) {
    const map = new Map<Id | null, Noded[]>()
    for (const n of log.nodes.values()) {
      let list = map.get(n.parent)
      if (!list) {
        list = []
        map.set(n.parent, list)
      }
      list.push(n)
    }
    for (const list of map.values()) {
      if (list.length > 1) list.sort((a, b) => a.id - b.id)
    }
    idx = map
    childrenIndexCache.set(log.nodes, idx)
  }
  return idx as ReadonlyMap<Id | null, readonly T[]>
}

/** Root → id, inclusive; [] for null. */
export const chain = <T extends Noded>(log: Log<T>, id: Id | null): T[] => {
  const out: T[] = []
  for (let n = id === null ? undefined : get(log, id); n; n = n.parent === null ? undefined : log.nodes.get(n.parent))
    out.push(n)
  return out.reverse() // pushed then reversed: an unshift per node made a chain O(depth²)
}
/** The reading line: root → head. */
export const path = <T extends Noded>(log: Log<T>): T[] => chain(log, log.head)
/** A parent's children in id order: the versions of a turn; `null` gives the roots, the threads. */
export const children = <T extends Noded>(log: Log<T>, parent: Id | null): T[] => {
  const list = childrenIndex(log).get(parent)
  return list ? [...list] : []
}
/** The subtree, the node itself first, in ascending id order. Traverses only the subtree via the adjacency index. */
const under = <T extends Noded>(log: Log<T>, id: Id): T[] => {
  const root = get(log, id)
  const idx = childrenIndex(log)
  const out: T[] = [root]
  for (let i = 0; i < out.length; i++) {
    const kids = idx.get(out[i].id)
    if (kids) for (const k of kids) out.push(k)
  }
  if (out.length > 1) out.sort((a, b) => a.id - b.id)
  return out
}
/** Every descendant of `id` in id order (excluding `id` itself). */
export const descendants = <T extends Noded>(log: Log<T>, id: Id): Id[] =>
  under(log, id)
    .slice(1)
    .map((n) => n.id)
/** How many nodes follow a node: what a checkout away from it leaves behind. */
export const below = <T extends Noded>(log: Log<T>, id: Id): number => {
  get(log, id)
  const idx = childrenIndex(log)
  const first = idx.get(id)
  if (!first) return 0
  let count = 0
  const stack: (readonly T[])[] = [first]
  while (stack.length) {
    const kids = stack.pop()!
    count += kids.length
    for (let i = 0; i < kids.length; i++) {
      const grand = idx.get(kids[i].id)
      if (grand) stack.push(grand)
    }
  }
  return count
}
/** The newest leaf in a node's subtree (the node itself when childless): the greatest id there. */
export const leaf = <T extends Noded>(log: Log<T>, id: Id): Id => {
  get(log, id)
  const idx = childrenIndex(log)
  const first = idx.get(id)
  if (!first) return id
  let max = id
  const stack: (readonly T[])[] = [first]
  while (stack.length) {
    const kids = stack.pop()!
    const lastId = kids[kids.length - 1].id
    if (lastId > max) max = lastId
    for (let i = 0; i < kids.length; i++) {
      const grand = idx.get(kids[i].id)
      if (grand) stack.push(grand)
    }
  }
  return max
}

// ───────── Writes: each decides a Change and returns the log after it; `apply` is the only mutation ─────────
export const apply = <T extends Noded>(log: Log<T>, c: Change<T>): Log<T> => {
  const landed = c.nodes?.length ? (c.node ? [c.node, ...c.nodes] : c.nodes) : c.node ? [c.node] : []
  if (!landed.length && !c.dropped?.length) {
    if (c.head !== null && !log.nodes.has(c.head)) throw missing(c.head)
    return { nodes: log.nodes, head: c.head, next: log.next }
  }
  const nodes = new Map(log.nodes)
  for (const id of c.dropped ?? []) nodes.delete(id)
  let maxNext = log.next as number
  for (const n of landed) {
    if (n.parent !== null && !nodes.has(n.parent)) throw missing(n.parent)
    nodes.set(n.id, n)
    if (n.id + 1 > maxNext) maxNext = n.id + 1
  }
  if (c.head !== null && !nodes.has(c.head)) throw missing(c.head)
  return { nodes, head: c.head, next: nextId(maxNext) }
}
const write = <T extends Noded>(log: Log<T>, c: Change<T>): Written<T> => [apply(log, c), c]
/** A new node under its parent (null: a root); it becomes head. */
export const add = <T extends Noded>(log: Log<T>, node: Omit<T, "id">): Written<T> =>
  write(log, { node: { ...node, id: log.next } as T, head: log.next })
/** A new node under its parent (null: a root) together with existing nodes replaced in one atomic Change; the new node becomes head. */
export const addWith = <T extends Noded>(log: Log<T>, node: Omit<T, "id">, also: readonly T[]): Written<T> => {
  for (const existing of also) {
    const was = get(log, existing.id)
    if (was.parent !== existing.parent) throw new Error(`node ${existing.id}: a replacement keeps its parent`)
  }
  return write(log, { node: { ...node, id: log.next } as T, ...(also.length && { nodes: also }), head: log.next })
}
/** The node replaced in place: id, parent and head kept. */
export const amend = <T extends Noded>(log: Log<T>, id: Id, patch: Partial<Omit<T, "id" | "parent">>): Written<T> =>
  write(log, { node: { ...get(log, id), ...patch }, head: log.head })
/** The node replaced whole (a key it no longer has is gone): id, parent and head kept. */
export const replace = <T extends Noded>(log: Log<T>, node: T): Written<T> => {
  const was = get(log, node.id)
  if (was.parent !== node.parent) throw new Error(`node ${node.id}: a replacement keeps its parent`)
  return write(log, { node, head: log.head })
}
/** Head moves to the newest leaf under the node (a version's whole follow-up comes back); null empties the line. */
export const checkout = <T extends Noded>(log: Log<T>, id: Id | null): Written<T> =>
  write(log, { head: id === null ? null : leaf(log, id) })
/** The node and everything under it leave; head inside the drop falls to the newest surviving leaf, or null. */
export const drop = <T extends Noded>(log: Log<T>, id: Id): Written<T> => {
  const dropped = under(log, id).map((n) => n.id)
  const droppedSet = new Set<Id>(dropped)
  let top = -1
  for (const k of log.nodes.keys()) {
    if (!droppedSet.has(k) && k > top) top = k
  }
  const head = log.head !== null && droppedSet.has(log.head) ? (top < 0 ? null : nextId(top)) : log.head
  return write(log, { dropped, head })
}

/** The authority's holder: one value, each commit written to the store as its Change (with the meta it carries);
 *  no store = memory. */
export const hold = <T extends Noded, M = unknown>(store?: Store<T, M>) => {
  let log = of(store?.read())
  return {
    get log() {
      return log
    },
    commit: ([next, c]: Written<T>, meta?: M): Change<T> => {
      store?.write(c, next, meta)
      log = next
      return c
    },
  }
}
