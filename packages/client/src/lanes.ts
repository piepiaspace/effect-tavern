// The log tree as threads of rows and lanes: a root is a thread, drawn on its own; row = depth within the thread.
// Under each parent, units are ordered deepest-subtree first (ties by earliest id), so continuing story trunks stay
// anchored left beside the turn ruler while dead-end swipe clusters and shorter side branches step right into the
// first free lane (reusing lanes whose earlier rows/branches have ended). Static: a function of ids, parents and
// lines only, never of head, so the picture holds still while head and the reading line move over it. The draft
// (the node being written) is placed under its parent as DRAFT. Pure: no Solid, no DOM.
import * as L from "@effect-tavern/runtime/src/log.ts"

export const DRAFT = -1
export interface Cell {
  ids: L.Id[] // one node, or a cluster's members in id order
  parent: L.Id | null
  thread: number
  row: number
  lane: number
}
export interface Thread {
  root: L.Id | null // null: a draft opening a new thread
  rows: number
  lanes: number
}
export interface Layout {
  threads: Thread[]
  cells: Cell[] // parents before children
  at: Map<L.Id | typeof DRAFT, Cell>
}

export const layout = <T extends L.Noded>(log: L.Log<T>, line: (n: T) => string, draftParent?: L.Id | null): Layout => {
  const childrenByParent = new Map<L.Id | null, T[]>()
  for (const n of log.nodes.values()) {
    let list = childrenByParent.get(n.parent)
    if (!list) {
      list = []
      childrenByParent.set(n.parent, list)
    }
    list.push(n)
  }
  for (const list of childrenByParent.values()) {
    if (list.length > 1) list.sort((a, b) => a.id - b.id)
  }
  const heightCache = new Map<L.Id, number>()
  const heightOf = (id: L.Id): number => {
    const hit = heightCache.get(id)
    if (hit !== undefined) return hit
    const kids = childrenByParent.get(id)
    let h = 0
    if (kids) {
      for (const k of kids) h = Math.max(h, 1 + heightOf(k.id))
    }
    heightCache.set(id, h)
    return h
  }
  const unitHeight = (ids: L.Id[]) => (ids.length === 1 ? heightOf(ids[0]) : 0)
  const units = (parent: L.Id): L.Id[][] => {
    const kids = childrenByParent.get(parent)
    if (!kids) return []
    const out: L.Id[][] = []
    const by = new Map<string, L.Id[]>()
    for (const k of kids) {
      if (childrenByParent.has(k.id)) out.push([k.id])
      else {
        const key = line(k)
        let u = by.get(key)
        if (!u) {
          u = []
          by.set(key, u)
          out.push(u)
        }
        u.push(k.id)
      }
    }
    if (out.length > 1) {
      out.sort((a, b) => unitHeight(b) - unitHeight(a) || a[0] - b[0])
    }
    return out
  }
  const threads: Thread[] = []
  const threadIdx = new Map<Thread, number>()
  const cells: Cell[] = []
  const at = new Map<L.Id | typeof DRAFT, Cell>()
  const open = (root: L.Id | null): Thread => {
    const t: Thread = { root, rows: 0, lanes: 0 }
    threadIdx.set(t, threads.length)
    threads.push(t)
    return t
  }
  const place = (t: Thread, ids: L.Id[], parent: L.Id | null, row: number, lane: number) => {
    const c: Cell = { ids, parent, thread: threadIdx.get(t)!, row, lane }
    cells.push(c)
    for (const id of ids) at.set(id, c)
    if (!ids.length) at.set(DRAFT, c)
    t.rows = Math.max(t.rows, row + 1)
    t.lanes = Math.max(t.lanes, lane + 1)
  }
  for (const r of childrenByParent.get(null) ?? []) {
    const t = open(r.id)
    const used: Set<number>[] = [] // per lane, occupied row indices
    const free = (fromRow: number, toRow: number, fromLane: number) => {
      let l = fromLane
      while (true) {
        const set = used[l]
        if (!set) return l
        let clash = false
        for (let row = fromRow; row <= toRow; row++) {
          if (set.has(row)) {
            clash = true
            break
          }
        }
        if (!clash) return l
        l++
      }
    }
    const visit = (ids: L.Id[], parent: L.Id | null, row: number, lane: number) => {
      place(t, ids, parent, row, lane)
      let set = used[lane]
      if (!set) used[lane] = set = new Set()
      set.add(row)
      if (ids.length === 1) {
        units(ids[0]).forEach((u, i) =>
          visit(u, ids[0], row + 1, i === 0 ? lane : free(row + 1, row + 1 + unitHeight(u), lane + 1)),
        )
      }
    }
    visit([r.id], null, 0, 0)
  }
  // the draft: its parent's lane when the cell below is free, else the first free lane right of it; a root draft
  // opens a thread
  if (draftParent === null) place(open(null), [], null, 0, 0)
  else if (draftParent !== undefined) {
    const p = at.get(draftParent)
    if (p) {
      const t = threads[p.thread]
      const row = p.row + 1
      let lane = p.lane
      while (cells.some((c) => c.thread === p.thread && c.row === row && c.lane === lane)) lane++
      place(t, [], draftParent, row, lane)
    }
  }
  return { threads, cells, at }
}
