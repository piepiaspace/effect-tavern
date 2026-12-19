// Notes at rest (#332): bodies shared by hash, the edges that keep them, and what is left when the nodes go.
import { committed, laid } from "@effect-tavern/runtime/support/perform.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { fake } from "@effect-tavern/provider"
import { makeSession, type Turn } from "@effect-tavern/runtime/src/session.ts"
import { hashUtf8, type ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { test } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { noteSteps } from "../src/sqlite-notes.ts"
import { latest } from "../src/sqlite-schema.ts"

const model = () => fake(() => ({ text: "" }))
const withLibrary = (
  body: (x: { lib: ReturnType<typeof library>; db: Database; data: ReturnType<typeof open> }) => void,
) => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-notes-"))
  const path = join(dir, "library.sqlite")
  const data = open(path)
  const lib = library({ data, model })
  const db = new Database(path, { readonly: true })
  try {
    lib.cards.install(chat, { via: "file" })
    body({ lib, db, data })
  } finally {
    lib.abort()
    db.close()
    data.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const held = (db: Database, ...bodies: string[]) =>
  bodies.filter((b) => db.query("select 1 from blob where hash = ?").get(hashUtf8(b)))
const edges = (db: Database) => db.query("select count(*) from note_ref").values()[0][0]

test("branches share a body, and the last node that names it takes it along", () =>
  withLibrary(({ lib, db, data }) => {
    const story = lib.stories.create(chat.id)
    const s = lib.session(story)
    const root = laid(s, { text: "Fog." }).node!.id
    const left = laid(s, { text: "Left." }, root).node!.id
    const right = laid(s, { text: "Right." }, root).node!.id
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s", body: "root body" }))
    committed(s.perform({ kind: "setNote", node: left, key: "k", summary: "s", body: "shared body" }))
    committed(s.perform({ kind: "setNote", node: right, key: "other", summary: "s", body: "shared body" }))
    assert.deepEqual(db.query("select count(*) from blob where hash = ?").values(hashUtf8("shared body")), [[1]])
    assert.equal(s.note(left, "k").body, "shared body")
    assert.equal(s.note(left, "k").before, "root body")
    assert.equal(s.note(right, "k").body, "root body") // a sibling's rewrite never crosses over

    // the tree as another process reads it
    const other = makeSession({
      card: chat,
      rows: () => ({}),
      model,
      store: data.store(story),
      evidence: data.evidence(story),
    })
    assert.deepEqual(other.detail(left).notes, s.detail(left).notes)
    assert.equal(other.note(right, "other").body, "shared body")

    committed(s.perform({ kind: "drop", node: left }))
    assert.deepEqual(held(db, "root body", "shared body"), ["root body", "shared body"])
    committed(s.perform({ kind: "drop", node: right }))
    assert.deepEqual(held(db, "root body", "shared body"), ["root body"])

    // rewritten in place: the node keeps the body it replaced, and lets go of the one before that
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s", body: "second" }))
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s", body: "third" }))
    assert.deepEqual(held(db, "root body", "second", "third"), ["second", "third"])
    committed(s.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/bond", value: 4 }] })) // an amend that says nothing of the notes
    assert.equal(s.note(root, "k").body, "third")
    committed(s.perform({ kind: "drop", node: root }))
    assert.equal(edges(db), 0)
    assert.deepEqual(db.query("select count(*) from blob where hash not in (select hash from checkpoint)").values(), [
      [0],
    ])
  }))

test("a deleted story leaves no edge and no body; another story's stay", () =>
  withLibrary(({ lib, db, data }) => {
    const [a, b] = [lib.stories.create(chat.id), lib.stories.create(chat.id)]
    for (const [story, own] of [
      [a, "only a"],
      [b, "only b"],
    ] as const) {
      const s = lib.session(story)
      const root = laid(s, { text: "Fog." }).node!.id
      committed(s.perform({ kind: "setNote", node: root, key: "own", summary: "s", body: own }))
      committed(s.perform({ kind: "setNote", node: root, key: "both", summary: "s", body: "both" }))
    }
    // a story reads its own notes only, though the blob is one
    assert.deepEqual(
      [
        ...data
          .evidence(a)
          .readNoteBodies([hashUtf8("only b"), hashUtf8("both")])
          .values(),
      ],
      ["both"],
    )
    const x = lib.stories.export(a)!
    assert.deepEqual(new Set(x.notes.values()), new Set(["only a", "both"]))
    lib.stories.del(a)
    assert.deepEqual(held(db, "only a", "only b", "both"), ["only b", "both"])
    lib.stories.del(b)
    assert.deepEqual(held(db, "only a", "only b", "both"), [])
    assert.equal(edges(db), 0)
  }))

test("SQLite and memory answer the same for a story's notes", () => {
  const data = open(":memory:")
  const lib = library({ data, model })
  try {
    lib.cards.install(chat, { via: "file" })
    const sessions = [lib.session(lib.stories.create(chat.id)), makeSession({ card: chat, rows: () => ({}), model })]
    const told = sessions.map((s) => {
      const root = laid(s, { text: "Fog." }).node!.id
      const kid = laid(s, { text: "Rain." }, root).node!.id
      committed(s.perform({ kind: "setNote", node: root, key: "a/b", summary: "one", body: "first" }))
      committed(s.perform({ kind: "setNote", node: kid, key: "a/b", summary: "two", body: "second" }))
      committed(s.perform({ kind: "setNote", node: kid, key: "a/c", summary: "three", body: "third" }))
      committed(s.perform({ kind: "forgetNote", node: kid, key: "a/c" }))
      const at = [s.detail(root).notes, s.detail(kid).notes, s.note(root, "a/b"), s.note(kid, "a/b")]
      committed(s.perform({ kind: "drop", node: kid }))
      return { at, after: [s.log.nodes.get(root)!.noteOps, s.note(root, "a/b")] }
    })
    assert.deepEqual(told[0], told[1])
  } finally {
    lib.abort()
    data.close()
  }
})

test("v27 gains note_ref and keeps every blob it had", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v28-"))
  const path = join(dir, "library.sqlite")
  try {
    const first = open(path)
    const lib = library({ data: first, model })
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    laid(lib.session(story), { text: "Fog." })
    lib.abort()
    first.close()
    const raw = new Database(path)
    raw.exec("drop table note_ref; alter table story drop column policy; pragma user_version = 27")
    const blobs = raw.query("select hash from blob order by hash").values()
    raw.close()
    const data = open(path)
    const db = new Database(path, { readonly: true })
    assert.equal(db.query("pragma user_version").values()[0][0], latest)
    assert.deepEqual(db.query("select hash from blob order by hash").values(), blobs)
    assert.equal(data.store<Turn>(story).read()!.nodes.length, 1)
    db.close()
    data.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("noteSteps skips unreferenced orphan bodies and store.write is a no-op after close", () =>
  withLibrary(({ lib, db }) => {
    const story = lib.stories.create(chat.id)
    const s = lib.session(story)
    const root = laid(s, { text: "Fog." }).node!.id
    const keptHash = hashUtf8("kept body")
    const orphanHash = hashUtf8("orphan body")
    const node = {
      ...s.log.nodes.get(root)!,
      noteOps: [
        {
          op: "upsert" as const,
          note: { key: "k", summary: "s", bodyHash: keptHash, turnRefs: [root], updatedAtTurn: root },
        },
      ],
    }
    const steps = noteSteps(
      story,
      [node],
      new Map<ObjectId, string>([
        [keptHash, "kept body"],
        [orphanHash, "orphan body"],
      ]),
    )
    const blobParams = steps.filter((st) => st.sql.includes("insert or ignore into blob")).map((st) => st.params?.[0])
    assert.deepEqual(blobParams, [keptHash])
    assert.deepEqual(held(db, "orphan body"), [])

    // Defense-in-depth: store.write after data.close() is a silent no-op (no throw)
    const mem = open(":memory:")
    const memLib = library({ data: mem, model })
    memLib.cards.install(chat, { via: "file" })
    const memStory = memLib.stories.create(chat.id)
    const store = mem.store<Turn>(memStory)
    const memSession = memLib.session(memStory)
    const change = laid(memSession, { text: "Hi." })
    const landed = memSession.log.nodes.get(change.node!.id)!
    mem.close()
    assert.doesNotThrow(() => store.write({ head: memSession.log.head, node: landed }, memSession.log))
  }))

test("recalledNotes keeps its CAS body alive in note_ref across rewrites and releases it when dropped", () =>
  withLibrary(({ lib, db, data }) => {
    const story = lib.stories.create(chat.id)
    const s = lib.session(story)
    const root = laid(s, { text: "Fog." }).node!.id
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s1", body: "v1 body" }))
    const v1Hash = hashUtf8("v1 body")
    const recallNode = laid(s, { text: "Later." }, root, { boundary: true }).node!.id
    // Simulate a turn node landing with recalledNotes pointing to v1Hash
    const store = data.store<Turn>(story)
    const cur = s.log.nodes.get(recallNode)!
    const withRecall: Turn = {
      ...cur,
      recalledNotes: [{ key: "k", summary: "s1", bodyHash: v1Hash, turnRefs: [root] }],
    }
    const nextNodes = new Map(s.log.nodes)
    nextNodes.set(recallNode, withRecall)
    store.write({ head: recallNode, node: withRecall }, { ...s.log, nodes: nextNodes })

    // Overwrite the note on root twice so root drops v1Hash even from supersedes
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s2", body: "v2 body" }))
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s3", body: "v3 body" }))
    assert.deepEqual(held(db, "v1 body", "v2 body", "v3 body"), ["v1 body", "v2 body", "v3 body"])
    assert.equal(data.evidence(story).readNoteBodies([v1Hash]).get(v1Hash), "v1 body")

    // Dropping the recalling node releases v1Hash
    committed(s.perform({ kind: "drop", node: recallNode }))
    assert.deepEqual(held(db, "v1 body", "v2 body", "v3 body"), ["v2 body", "v3 body"])
  }))

test("amending a node in place to clear noteOps and recalledNotes deletes note_ref and GCs released blobs", () =>
  withLibrary(({ lib, db, data }) => {
    const story = lib.stories.create(chat.id)
    const s = lib.session(story)
    const root = laid(s, { text: "Fog." }).node!.id
    committed(s.perform({ kind: "setNote", node: root, key: "k", summary: "s", body: "only here" }))
    assert.deepEqual(held(db, "only here"), ["only here"])
    assert.equal(edges(db), 1)

    // Amend root in place with both noteOps and recalledNotes cleared (undefined)
    const store = data.store<Turn>(story)
    const { noteOps: _n, recalledNotes: _r, ...cleared } = s.log.nodes.get(root)!
    const nextNodes = new Map(s.log.nodes)
    nextNodes.set(root, cleared)
    store.write({ head: root, node: cleared }, { ...s.log, nodes: nextNodes })

    assert.equal(edges(db), 0)
    assert.deepEqual(held(db, "only here"), [])
  }))
