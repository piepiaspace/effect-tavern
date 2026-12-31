import { test } from "vite-plus/test"
import { NodeId } from "../src/ids.ts"
// src/log.ts through its interface: ids, head, versions, threads, drop, the replica equal to the authority, the store.
import assert from "node:assert/strict"
import * as L from "../src/log.ts"

interface N extends L.Noded {
  text: string
}
const ids = (ns: readonly N[]) => ns.map((n) => n.id)

// a root, two versions of the second turn, a follow-up under the second version
let log = L.of<N>()
let c: L.Change<N>
test("versions, a follow-up, and checkouts along the line", () => {
  ;[log, c] = L.add(log, { parent: null, text: "root" })
  assert.deepEqual(c, { node: { id: 0, parent: null, text: "root" }, head: 0 })
  ;[log] = L.add(log, { parent: NodeId.make(0), text: "a" })
  ;[log] = L.add(log, { parent: NodeId.make(0), text: "b" })
  ;[log] = L.add(log, { parent: NodeId.make(2), text: "b2" })
  assert.deepEqual([log.head, ids(L.path(log))], [3, [0, 2, 3]]) // a new node is head; the line runs to it
  assert.deepEqual(ids(L.children(log, NodeId.make(0))), [1, 2]) // the versions, in id order
  assert.deepEqual(
    [L.below(log, NodeId.make(0)), L.below(log, NodeId.make(2)), L.below(log, NodeId.make(3))],
    [3, 1, 0],
  )
  assert.deepEqual([L.leaf(log, NodeId.make(0)), L.leaf(log, NodeId.make(1)), L.leaf(log, NodeId.make(2))], [3, 1, 3])
})

test("a deep line reads root → head (a chain is built by push and one reverse, not an unshift per node)", () => {
  const line = [...Array(2000).keys()]
  const deep = L.of<N>({
    nodes: line.map((id) => ({ id: NodeId.make(id), parent: id ? NodeId.make(id - 1) : null, text: "" })),
    head: NodeId.make(1999),
  })
  assert.deepEqual(ids(L.path(deep)), line)

  // checkout: a version's whole follow-up comes back; null empties the line, the nodes stay
  ;[log, c] = L.checkout(log, NodeId.make(1))
  assert.deepEqual([c, ids(L.path(log))], [{ head: 1 }, [0, 1]])
  ;[log] = L.checkout(log, NodeId.make(2))
  assert.deepEqual(ids(L.path(log)), [0, 2, 3])
  ;[log] = L.checkout(log, null)
  assert.deepEqual([log.head, L.path(log), log.nodes.size], [null, [], 4])
  ;[log] = L.add(log, { parent: null, text: "thread 2" }) // the next root: a second thread
  assert.deepEqual([log.head, ids(L.children(log, null))], [4, [0, 4]])

  // amend keeps id, parent and head
  ;[log, c] = L.amend(log, NodeId.make(1), { text: "a'" })
  assert.deepEqual([c.node, c.head, L.get(log, NodeId.make(1)).parent], [{ id: 1, parent: 0, text: "a'" }, 4, 0])

  // drop: the subtree in id order; head inside falls to the newest surviving leaf; ids never come back
  ;[log] = L.checkout(log, NodeId.make(2))
  ;[log, c] = L.drop(log, NodeId.make(2))
  assert.deepEqual([c.dropped, c.head, [...log.nodes.keys()]], [[2, 3], 4, [0, 1, 4]])
  ;[log, c] = L.add(log, { parent: NodeId.make(1), text: "after the hole" })
  assert.equal(c.node!.id, 5)
  ;[log, c] = L.drop(log, NodeId.make(0))
  assert.deepEqual([c.dropped, c.head], [[0, 1, 5], 4])
  ;[log, c] = L.drop(log, NodeId.make(4))
  assert.deepEqual([c, log.nodes.size], [{ dropped: [4], head: null }, 0])
  const auth = L.hold<N>()
  const commit = (w: [L.Log<N>, L.Change<N>]) => kept.push(auth.commit(w))
  commit(L.add(auth.log, { parent: null, text: "r" }))
  commit(L.add(auth.log, { parent: NodeId.make(0), text: "x" }))
  commit(L.add(auth.log, { parent: NodeId.make(0), text: "y" }))
  commit(L.amend(auth.log, NodeId.make(1), { text: "x'" }))
  commit(L.checkout(auth.log, NodeId.make(1)))
  commit(L.drop(auth.log, NodeId.make(2)))
  const replica = kept.reduce(L.apply, L.of<N>())
  assert.deepEqual(L.snapshot(replica), L.snapshot(auth.log))
})

// the replica: applying every Change in order equals the authority
const kept: L.Change<N>[] = []

test("the store: reloaded from what it wrote is the same log, and a dropped tail's id does not come back", () => {
  // the store: reloaded from what it wrote is the same log, and a dropped tail's id does not come back. Two adapters of
  // the one seam: a snapshot store writes the log whole, a row store keeps the changes (and head and next beside them).
  let disk: L.Snapshot<N> | undefined
  const store: L.Store<N> = { read: () => disk, write: (_, log) => void (disk = L.snapshot(log)) }
  const rows: { changes: L.Change<N>[]; head: L.Id | null; next: L.Id } = {
    changes: [],
    head: null,
    next: NodeId.make(0),
  }
  const rowStore: L.Store<N> = {
    read: () => ({ ...L.snapshot(rows.changes.reduce(L.apply, L.of<N>())), head: rows.head, next: rows.next }),
    write: (c, log) => void (rows.changes.push(c), (rows.head = log.head), (rows.next = log.next)),
  }
  for (const s of [store, rowStore]) {
    const h = L.hold<N>(s)
    h.commit(L.add(h.log, { parent: null, text: "r" }))
    h.commit(L.add(h.log, { parent: NodeId.make(0), text: "c" }))
    h.commit(L.drop(h.log, NodeId.make(1)))
    const back = L.hold<N>(s)
    assert.deepEqual(L.snapshot(back.log), L.snapshot(h.log))
    assert.equal(back.commit(L.add(back.log, { parent: NodeId.make(0), text: "d" })).node!.id, 2)
  }
})

test("a snapshot from before ids were kept: next is one past the greatest present", () => {
  assert.equal(L.of<N>({ nodes: [{ id: NodeId.make(0), parent: null, text: "r" }], head: NodeId.make(0) }).next, 1)
})

test("errors: an unknown id, a child of a missing parent, a head that is not there; the log is untouched", () => {
  assert.throws(() => L.get(log, NodeId.make(9)), /no node 9/)
  assert.throws(() => L.add(log, { parent: NodeId.make(9), text: "" }), /no node 9/)
  assert.throws(() => L.apply(log, { head: NodeId.make(9) }), /no node 9/)
  assert.throws(() => L.drop(log, NodeId.make(9)), /no node 9/)
})

test("incremental children index matches fresh Log.of(Log.snapshot(log)) across mutations, immutability, and raw apply edge cases", () => {
  const assertParity = (cur: L.Log<N>) => {
    const fresh = L.of(L.snapshot(cur))
    assert.deepEqual(L.children(cur, null), L.children(fresh, null))
    for (const id of cur.nodes.keys()) {
      assert.deepEqual(L.children(cur, id), L.children(fresh, id))
      assert.deepEqual(L.descendants(cur, id), L.descendants(fresh, id))
      assert.equal(L.below(cur, id), L.below(fresh, id))
      assert.equal(L.leaf(cur, id), L.leaf(fresh, id))
    }
  }

  let cur = L.of<N>()
  ;[cur] = L.add(cur, { parent: null, text: "r0" })
  // Prime cache on cur before writes
  assertParity(cur)

  ;[cur] = L.add(cur, { parent: NodeId.make(0), text: "c1" })
  ;[cur] = L.add(cur, { parent: NodeId.make(0), text: "c2" })
  ;[cur] = L.add(cur, { parent: NodeId.make(1), text: "c3" })
  assertParity(cur)

  // Snapshot old log before further mutations to verify immutability
  const beforeMutations = cur

  // amend, replace, and addWith must update node references in parent buckets (never stale)
  ;[cur] = L.amend(cur, NodeId.make(1), { text: "c1-amended" })
  assert.equal(L.children(cur, NodeId.make(0))[0].text, "c1-amended")
  assert.equal(L.children(beforeMutations, NodeId.make(0))[0].text, "c1")
  assertParity(cur)

  ;[cur] = L.replace(cur, { id: NodeId.make(2), parent: NodeId.make(0), text: "c2-replaced" })
  assert.equal(L.children(cur, NodeId.make(0))[1].text, "c2-replaced")
  assertParity(cur)

  ;[cur] = L.addWith(cur, { parent: NodeId.make(2), text: "c4" }, [
    { id: NodeId.make(1), parent: NodeId.make(0), text: "c1-addWith" },
  ])
  assert.equal(L.children(cur, NodeId.make(0))[0].text, "c1-addWith")
  assertParity(cur)

  // Drop empties a parent bucket (node 1 had only child 3)
  ;[cur] = L.drop(cur, NodeId.make(3))
  assert.deepEqual(L.children(cur, NodeId.make(1)), [])
  assert.equal(L.leaf(cur, NodeId.make(1)), 1)
  assertParity(cur)

  // Re-add under previously emptied parent bucket
  ;[cur] = L.add(cur, { parent: NodeId.make(1), text: "c5-readded" })
  assertParity(cur)

  // Raw apply edge cases: out-of-order IDs, duplicate IDs in dropped & landed, reparenting, drop+re-add
  cur = L.apply(cur, {
    nodes: [
      { id: NodeId.make(20), parent: NodeId.make(0), text: "oo-20" },
      { id: NodeId.make(10), parent: NodeId.make(0), text: "oo-10" },
    ],
    head: NodeId.make(20),
  })
  assertParity(cur)

  // Reparent node 10 from parent 0 to parent 2, plus duplicate id 20 in landed (last wins, different parent)
  cur = L.apply(cur, {
    nodes: [
      { id: NodeId.make(10), parent: NodeId.make(2), text: "moved-10" },
      { id: NodeId.make(20), parent: NodeId.make(1), text: "dup-20-first" },
      { id: NodeId.make(20), parent: NodeId.make(2), text: "dup-20-second" },
    ],
    head: NodeId.make(20),
  })
  assertParity(cur)

  // Duplicate IDs in dropped + unknown id in dropped + drop and re-add same id under a new parent
  cur = L.apply(cur, {
    dropped: [NodeId.make(20), NodeId.make(20), NodeId.make(999), NodeId.make(10)],
    node: { id: NodeId.make(10), parent: NodeId.make(1), text: "reborn-10" },
    head: NodeId.make(10),
  })
  assertParity(cur)

  // Validation error in apply must leave prior log and its cached index untouched
  const beforeError = cur
  assert.throws(
    () =>
      L.apply(beforeError, {
        node: { id: NodeId.make(50), parent: NodeId.make(404), text: "bad-parent" },
        head: NodeId.make(50),
      }),
    /no node 404/,
  )
  assert.throws(
    () =>
      L.apply(beforeError, {
        node: { id: NodeId.make(50), parent: NodeId.make(0), text: "bad-head" },
        head: NodeId.make(404),
      }),
    /no node 404/,
  )
  assertParity(beforeError)

  // Cross compaction threshold (>64 distinct parents) and verify both new and old logs stay accurate
  let compacting = cur
  for (let i = 0; i < 70; i++) {
    const parent = i === 0 ? NodeId.make(0) : NodeId.make(compacting.next - 1)
    ;[compacting] = L.add(compacting, { parent, text: `chain-${i}` })
  }
  assertParity(compacting)
  assertParity(beforeMutations)
})
