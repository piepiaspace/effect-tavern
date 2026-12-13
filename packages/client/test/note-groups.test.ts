// The branch's notes as the inspector lists them, and how a dream reads there.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { NoteMeta } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { chain, digest, directed, directRole, rows, type Call } from "../src/inspect.ts"
import { formatTurnRanges, isNoteKey, noteGroups } from "../src/note-groups.ts"

const note = (key: string): NoteMeta => ({ key, summary: key, turnRefs: [NodeId.make(1)] }) as unknown as NoteMeta

test("notes that share a first name stand together where the newest is, the lone ones last", () => {
  const shown = noteGroups(["钟楼", "阿列/钥匙", "渡口/船", "阿列", "阿列/灯/油"].map(note)).map((g) => [
    g.name,
    g.notes.map((n) => n.label),
  ])
  assert.deepEqual(shown, [
    ["阿列", ["钥匙", "阿列", "灯/油"]],
    [undefined, ["钟楼", "渡口/船"]],
  ])
  assert.deepEqual(noteGroups([]), [])
})

test("a key is one to four names, at most 120 chars and without control characters", () => {
  assert.deepEqual(
    ["", " / ", "a", "a/b/c/d", "a/b/c/d/e", "a".repeat(120), "a".repeat(121), "a/b\u0000c", "a/b\nc"].map(isNoteKey),
    [false, false, true, true, false, true, false, false, false],
  )
})

test("a dream is told from the turn's own direct calls, with the notes it wrote", () => {
  const call = (phase: Call["phase"], extra: Partial<Call> = {}): Call => ({
    kind: "call",
    phase,
    msgs: [],
    out: {},
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ms: 0,
    model: "m",
    ...extra,
  })
  const out = {
    notes: [{ key: "阿列/钥匙", summary: "两把", body: "铜的还了。", turns: [1] }, { key: 1 }],
    forget: ["渡口/船"],
  }
  const rs = rows([call("narrate"), call("direct"), call("direct", { task: "dream", out })], { end: "end" })
  assert.deepEqual([directRole(rs, 1), directRole(rs, 2)], ["post-turn", "dream"])
  assert.deepEqual(directed(rs[2]), { notes: [{ key: "阿列/钥匙", body: "铜的还了。" }], forget: ["渡口/船"] })
  assert.deepEqual(digest(rs[2], { deliveries: [], fields: [] } as never).pills, [{ word: "notes", n: 1 }])
  assert.deepEqual(
    chain([], { landed: false, untold: true, notebook: true, notes: true }).map((l) => l.id),
    ["input", "untold", "notebook", "notes"],
  )
})

test("formatTurnRanges collapses consecutive turns into compact ranges and caps disjoint runs", () => {
  assert.equal(formatTurnRanges([]), "")
  assert.equal(formatTurnRanges([1]), "1")
  assert.equal(formatTurnRanges([2, 1, 2]), "1–2")
  assert.equal(formatTurnRanges([1, 2, 3, 5, 8, 9]), "1–3, 5, 8–9")
  assert.equal(formatTurnRanges([1, 3, 5, 7, 9]), "1–9 · 5")
})
