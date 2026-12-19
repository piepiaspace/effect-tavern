import { test } from "vite-plus/test"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
import { latest } from "../src/sqlite-schema.ts"
// v32 → v33 (sqlite-causal-nodes.ts): a node's four folded slots become its facts by source, its `end` its prose
// status and `over`, a turn's lookup is marked settled unless it stopped before any prose, and a turn carries the plan
// it ran under (a laid node none); every other key and every call filed under the node stay as they were.

const text = (s: string) => [{ type: "text", text: s }]
const bond = (value: number) => ({ op: "replace", path: "/bond", value })
const OLD = [
  // a greeting with its opening's effects
  {
    id: 0,
    parent: null,
    input: { text: "" },
    opening: { patches: [bond(1)], events: ["met"] },
    patches: [],
    events: [],
    end: "end",
    reply: text("Opening."),
    theaters: {},
  },
  // a narrated turn: record's write and events, two acts and a field set by hand after it, its counter at 2, and the
  // window start it once stored (the window is the path's now, nothing of it stored)
  {
    id: 1,
    parent: 0,
    input: { text: "go" },
    windowStart: 0,
    patches: [bond(4)],
    events: ["warm"],
    adjustPatch: [bond(5), bond(6), bond(0)],
    actSeq: 2,
    end: "end",
    reply: text("You go."),
    theaters: { aside: "A" },
    stages: { record: { status: "committed" } },
  },
  // the card's over closed a stopped turn
  { id: 2, parent: 1, input: { text: "again" }, end: "over", beforeOver: "stopped", reply: text("Yo") },
  // a passage's end, its prose written from the passage's note
  { id: 3, parent: 1, input: { text: "", note: "dawn" }, passage: true, end: "over", reply: text("Dawn.") },
  // the player's own prose, and a turn that wrote none
  { id: 4, parent: 1, input: { text: "go" }, sibling: "edit", end: "end", reply: text("My words.") },
  { id: 5, parent: 1, input: { text: "go" }, end: "truncated", reply: [] },
  { id: 6, parent: 1, input: { text: "" }, end: "end", reply: [] },
  // stopped before a word: whether its lookup settled is not known, so a retry looks up again
  { id: 7, parent: 1, input: { text: "wait" }, end: "stopped", reply: [] },
]

test("v32 → v33: each node's facts by source, its prose status and its over, exactly as the old slots held them", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-causal-nodes-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    db.exec("pragma foreign_keys=on")
    db.prepare("insert into story (id, card, head, next, updated) values (1, 'wuxia', 1, 8, 1)").run()
    for (const n of OLD) {
      db.prepare("insert into node (story, id, parent, json) values (1, ?, ?, ?)").run(
        n.id,
        n.parent,
        JSON.stringify(n),
      )
    }
    db.prepare("insert into call (story, node, json) values (1, 1, ?)").run(JSON.stringify({ phase: "record" }))
    // the dreaming switches a turn ran under: the story's own, else its card's
    db.prepare("insert into card (id, title, json, updated) values ('quiet', 'quiet', ?, 1)").run(
      JSON.stringify({ id: "quiet", fiction: [], greetings: [], lore: [], guard: [], memory: { dreaming: false } }),
    )
    db.exec("alter table story drop column policy; alter table story add column dreaming integer")
    for (const [story, card, dreaming] of [
      [2, "quiet", null],
      [3, "quiet", 1],
      [4, "wuxia", 0],
    ] as const) {
      db.prepare("insert into story (id, card, head, next, updated, dreaming) values (?, ?, 0, 1, 1, ?)").run(
        story,
        card,
        dreaming,
      )
      db.prepare("insert into node (story, id, parent, json) values (?, 0, null, ?)").run(
        story,
        JSON.stringify({ id: 0, parent: null, input: { text: "go" }, end: "end", reply: text("Gone.") }),
      )
    }
    db.exec("pragma user_version = 32")
    db.close()

    open(file).close()
    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], latest)
      const node = (id: number, story = 1) =>
        JSON.parse(
          (after.query("select json from node where story = ? and id = ?").get(story, id) as { json: string }).json,
        )
      const all = {
        lookup: true,
        narrate: true,
        polish: true,
        record: true,
        theater: true,
        offstage: true,
        dream: true,
      }
      assert.deepEqual(node(0), {
        id: 0,
        parent: null,
        input: { text: "" },
        pre: { patches: [bond(1)], events: ["met"] },
        proseStatus: "supplied",
        reply: text("Opening."),
        theaters: {},
      })
      assert.deepEqual(node(1), {
        id: 1,
        parent: 0,
        input: { text: "go" },
        record: { patches: [bond(4)], events: ["warm"] },
        amendments: [{ kind: "migrated", patches: [bond(5), bond(6), bond(0)] }],
        actCount: 2,
        proseStatus: "generated",
        reply: text("You go."),
        theaters: { aside: "A" },
        stages: { record: { status: "committed" }, lookup: { status: "committed" } },
        frozenPlan: all,
      })
      const statuses = [2, 3, 4, 5, 6, 7].map((id) => {
        const n = node(id)
        for (const gone of ["end", "beforeOver", "opening", "patches", "events", "adjustPatch", "actSeq"])
          assert.equal(gone in n, false, `${id} ${gone}`)
        const off = n.frozenPlan && Object.keys(n.frozenPlan).filter((s) => !n.frozenPlan[s])
        return [n.proseStatus, n.over, n.stages?.lookup?.status, off?.join(" ") ?? "laid"]
      })
      assert.deepEqual(statuses, [
        ["stopped", "rule", "committed", ""],
        ["generated", "passage", "committed", ""],
        ["supplied", undefined, "committed", "lookup narrate polish"], // the player's own prose
        ["truncated", undefined, "committed", ""],
        ["omitted", undefined, undefined, "laid"],
        ["stopped", undefined, undefined, ""],
      ])
      assert.deepEqual(
        [2, 3, 4].map((story) => node(0, story).frozenPlan.dream),
        [false, true, false],
      )
      assert.equal(after.query("select count(*) from call where story = 1 and node = 1").values()[0][0], 1)
    } finally {
      after.close()
    }

    // the library opens the migrated story whole
    const data = open(file)
    try {
      const nodes = data.store(StoryId.make(1)).read()!.nodes
      assert.equal(nodes.length, OLD.length)
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
