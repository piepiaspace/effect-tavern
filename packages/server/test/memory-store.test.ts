// A story's rows as a MemoryStorePort: a note delta written through the port reads back through it, and through the
// story's own store.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { planUpsert } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { Turn } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { sqliteMemoryStore } from "../src/sqlite-memory.ts"

const turn = (text: string, prose: string): Omit<Turn, "id" | "parent"> => ({
  input: { text },
  deliveries: [],
  read: [],
  end: "end",
  reply: [{ type: "text", text: prose }],
  patches: [],
  events: [],
  theaters: {},
})

test("a note delta written to a story's rows reads back through the port and the story", () => {
  const data = open(":memory:")
  const story = data.stories.create(CardId.make("memory"))
  const tree = L.hold(data.store<Turn>(story))
  tree.commit(L.add(tree.log, { ...turn("Who keeps the light?", "Ana keeps the light."), parent: null }))
  tree.commit(L.add(tree.log, { ...turn("And the boat?", "The boat is hers."), parent: tree.log.head }))
  const anchor = tree.log.head!
  const store = sqliteMemoryStore(data, story)
  const path = store.readBranch(anchor)
  assert.deepEqual(
    path.map((t) => t.input.text),
    ["Who keeps the light?", "And the boat?"],
  )
  const plan = planUpsert(path, store.readNotes(anchor), {
    key: "people/ana",
    summary: "Ana, the keeper",
    body: "Keeps the light; owns the boat.",
    turnRefs: path.map((t) => t.id),
  })
  store.commitNotes(anchor, plan)
  const notes = store.readNotes(anchor)
  const note = notes.get("people/ana")!
  assert.equal(note.summary, "Ana, the keeper")
  assert.equal(store.readNoteBodies([note.bodyHash]).get(note.bodyHash), "Keeps the light; owns the boat.")
  // the story itself reads the amended node: what the port wrote is the story's
  const reread = L.of(data.store<Turn>(story).read())
  assert.deepEqual(L.get(reread, anchor).noteOps, plan.ops)
  assert.equal(L.get(reread, anchor).dreamt, true)
  assert.ok(store.searchHistory({ anchorNodeId: anchor, query: "boat" }).hits.length > 0)
  data.close()
})
