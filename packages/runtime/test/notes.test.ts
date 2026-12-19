import { committed, laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { test } from "vite-plus/test"
import {
  joinPlans,
  makeNoteFold,
  mergeNoteOps,
  noteHashes,
  notesUnder,
  planForget,
  planUpsert,
  searchNotes,
  withoutTouched,
  type NoteDeltaOp,
} from "../src/context-engine/notes.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, Rejected } from "../src/session.ts"
import { hashUtf8, type ObjectId } from "../src/storage.ts"
import { chat } from "./cards/index.ts"

const turn = (id: number, parent: number | null, noteOps?: readonly NoteDeltaOp[]): Turn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text: "go on" },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: "prose" }],
  theaters: {},
  ...(noteOps && { noteOps }),
})
const none = new Map()
const upsert = (path: readonly Turn[], key: string, body: string, refs: readonly number[] = [path.at(-1)!.id]) =>
  planUpsert(path, makeNoteFold()(path), { key, summary: `about ${key}`, body, turnRefs: refs })

test("notes fold along a branch: inherited, overridden by key, never a sibling's", () => {
  const fold = makeNoteFold()
  const root = turn(0, null)
  const a = turn(1, 0, upsert([root, turn(1, 0)], "人物/林晚", "guarded").ops)
  const left = turn(2, 1, upsert([root, a, turn(2, 1)], "人物/林晚", "warmer").ops)
  const right = turn(3, 1, [{ op: "forget", key: "人物/林晚" }])
  const quiet = turn(4, 2)
  assert.equal(fold([root]).size, 0)
  assert.equal(fold([root, a]).get("人物/林晚")?.bodyHash, hashUtf8("guarded"))
  const warm = fold([root, a, left]).get("人物/林晚")!
  assert.equal(warm.bodyHash, hashUtf8("warmer"))
  assert.equal(warm.supersedes, hashUtf8("guarded"))
  assert.equal(fold([root, a, right]).size, 0)
  // a turn that wrote nothing answers with the very same map, and so does a second read
  assert.equal(fold([root, a, left, quiet]), fold([root, a, left]))

  // an ancestor written later reaches the branches that said nothing about the key, and only those
  const late = { ...a, noteOps: mergeNoteOps(a.noteOps, upsert([root, a], "地点/雾港", "a port").ops) }
  assert.deepEqual([...fold([root, late, left]).keys()], ["地点/雾港", "人物/林晚"])
  assert.equal(fold([root, late, left]).get("人物/林晚")?.bodyHash, hashUtf8("warmer"))
  assert.deepEqual([...fold([root, late, right]).keys()], ["地点/雾港"])
})

test("a note cites turns of its own branch, or is refused", () => {
  const path = [turn(0, null), turn(1, 0), turn(4, 1)]
  for (const [refs, why] of [
    [[], /turnRefs is empty/],
    [[2], /#2 is not on this branch/],
    [[1, 9], /#9 is not on this branch/],
  ] as const)
    assert.throws(() => upsert(path, "k", "b", refs), why)
  const { ops, bodies } = upsert(path, "k", "b", [4, 1, 4])
  assert.deepEqual(ops[0].op === "upsert" && ops[0].note.turnRefs, [1, 4])
  assert.deepEqual([...bodies], [[hashUtf8("b"), "b"]])
})

test("a key is one to four names in any script", () => {
  const path = [turn(0, null)]
  const keyOf = (key: string) => {
    const op = upsert(path, key, "b").ops[0]
    return op.op === "upsert" ? op.note.key : undefined
  }
  assert.equal(keyOf("人物 / 林晚/ first meeting /"), "人物/林晚/first meeting")
  assert.equal(keyOf("a/b/c/d"), "a/b/c/d")
  for (const bad of ["", "  ", "/", "a/b/c/d/e", "a\nb", "x".repeat(121)]) assert.throws(() => keyOf(bad), Rejected)
  const long = { key: "k", body: "b", turnRefs: [0] }
  assert.ok(planUpsert(path, none, { ...long, summary: "😀".repeat(200) }))
  assert.throws(() => planUpsert(path, none, { ...long, summary: "😀".repeat(201) }), /longer than 200/)
  assert.throws(() => planUpsert(path, none, { ...long, summary: "s", body: "\ud83d" }), /well-formed/)
})

test("rewriting the same body supersedes nothing; a node keeps the body it replaced", () => {
  const root = turn(0, null)
  const first = upsert([root], "k", "one").ops
  const again = upsert([{ ...root, noteOps: first }], "k", "one").ops
  assert.equal(again[0].op === "upsert" && again[0].note.supersedes, undefined)
  const second = mergeNoteOps(first, upsert([{ ...root, noteOps: first }], "k", "two").ops)
  assert.equal(second.length, 1)
  assert.deepEqual(noteHashes(second), [hashUtf8("two"), hashUtf8("one")])
  assert.deepEqual(noteHashes([{ op: "forget", key: "k" }]), [])
})

test("late ops give way to the keys written meanwhile", () => {
  const path = [turn(0, null)]
  const started = upsert(path, "kept", "one").ops
  const now = mergeNoteOps(started, upsert(path, "player", "mine").ops)
  const late = [...upsert(path, "kept", "two").ops, ...upsert(path, "player", "theirs").ops]
  const at = (noteOps: readonly NoteDeltaOp[]) => makeNoteFold()([{ ...path[0], noteOps }])
  assert.deepEqual(withoutTouched(late, at(started), at(now)), [late[0]])
  // retired meanwhile, or rewritten on an ancestor: the same
  assert.deepEqual(withoutTouched(late, at(started), at([{ op: "forget", key: "kept" }])), [late[1]])
})

test("a prefix names whole segments; a search needs every term, in the key, the summary or the body", () => {
  const path = [turn(0, null)]
  const all = [
    ["人物/林", "wears a Copper ring"],
    ["人物/林晚", "hides the ledger"],
    ["地点", "a port"],
  ].flatMap(([key, body]) => upsert(path, key, body).ops)
  const notes = makeNoteFold()([{ ...path[0], noteOps: all }])
  assert.deepEqual(
    notesUnder(notes, "人物/林").map((n) => n.key),
    ["人物/林"],
  )
  assert.equal(notesUnder(notes, "人物").length, 2)
  assert.equal(notesUnder(notes).length, 3)
  const bodies = () => new Map([[hashUtf8("wears a Copper ring"), "wears a Copper ring"]])
  assert.deepEqual(
    searchNotes(notes, "人物 copper", bodies).map((n) => n.key),
    ["人物/林"],
  )
  assert.deepEqual(searchNotes(notes, "人物 port", bodies), [])
  assert.deepEqual(searchNotes(notes, " ", bodies), [])
  assert.throws(() => planForget(notes, "人物"), /no such note/)
})

test("the player writes, reads and retires a note; an edited sibling starts without it", () => {
  const s = makeSession({ card: chat, rows: () => ({}), model: () => fake(() => ({ text: "" })) })
  const root = laid(s, { text: "Fog." }).node!.id
  const child = laid(s, { text: "Rain." }, root).node!.id
  committed(
    s.perform({ kind: "setNote", node: root, key: "人物/林晚", summary: "guarded", body: "She counts the exits." }),
  )
  committed(
    s.perform({ kind: "setNote", node: child, key: "人物/林晚", summary: "warmer", body: "She stopped counting." }),
  )
  const [note] = s.detail(child).notes
  assert.deepEqual(note.turnRefs, [root]) // a rewrite keeps the evidence it stood on
  assert.equal(note.updatedAtTurn, child)
  assert.deepEqual(s.note(child, "人物/林晚"), {
    key: "人物/林晚",
    body: "She stopped counting.",
    before: "She counts the exits.",
  })
  committed(s.perform({ kind: "forgetNote", node: child, key: "人物/林晚" }))
  assert.deepEqual(s.detail(child).notes, [])
  assert.equal(s.detail(root).notes.length, 1)
  assert.throws(() => s.note(child, "人物/林晚"), Rejected)
  assert.throws(() => committed(s.perform({ kind: "forgetNote", node: child, key: "人物/林晚" })), Rejected)
})

test("joinPlans prunes orphan bodies and searchNotes only batch-reads bodies for non-key/summary matches", () => {
  const path = [turn(0, null)]
  const p1 = upsert(path, "人物/林", "old body")
  const p2 = upsert(path, "人物/林", "new body")
  const joined = joinPlans([p1, p2])
  assert.equal(joined.bodies.has(hashUtf8("old body")), false, "overwritten op body is pruned")
  assert.equal(joined.bodies.has(hashUtf8("new body")), true)

  const notes = makeNoteFold()([
    {
      ...path[0],
      noteOps: [
        ...upsert(path, "人物/林", "wears a Copper ring").ops,
        ...upsert(path, "地点/雾港", "silent harbor").ops,
      ],
    },
  ])
  const requested: ObjectId[][] = []
  const readBodies = (hashes: readonly ObjectId[]) => {
    requested.push([...hashes])
    return new Map([
      [hashUtf8("wears a Copper ring"), "wears a Copper ring"],
      [hashUtf8("silent harbor"), "silent harbor"],
    ])
  }
  // Matches on key+summary for "人物/林" (summary is "人物/林"), only "地点/雾港" needs body read
  const byKey = searchNotes(notes, "人物", readBodies)
  assert.deepEqual(
    byKey.map((n) => n.key),
    ["人物/林"],
  )
  assert.deepEqual(requested, [[hashUtf8("silent harbor")]])

  // When every note matches on key+summary, bodies callback is not called at all
  requested.length = 0
  const allBySummary = searchNotes(notes, "/", readBodies)
  assert.equal(allBySummary.length, 2)
  assert.equal(requested.length, 0)
})
