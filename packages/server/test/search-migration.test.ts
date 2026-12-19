import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { migrateNodeSearch } from "../src/sqlite-search.ts"
import { historyOf } from "@effect-tavern/runtime/src/history.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"

interface TestNode {
  id: NodeId
  parent: NodeId | null
  input?: { text: string; note?: string; invoke?: string[] }
  reply?: { type: "text" | "reasoning"; text: string }[]
  stages?: { record?: { status: string } }
}

const checkFtsIntegrity = (file: string) => {
  const raw = new Database(file)
  try {
    raw.exec("insert into node_fts(node_fts, rank) values('integrity-check', 1)")
  } finally {
    raw.close()
  }
}

const readNodeText = (file: string) => {
  const raw = new Database(file)
  try {
    return raw
      .query("select story, node, text, note, prose, is_turn from node_text order by story, node")
      .all() as Record<string, unknown>[]
  } finally {
    raw.close()
  }
}

test("v20 → v21 backfill matches live v21 writes and passes FTS5 rank=1 integrity-check", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-search-v21-"))
  const v20File = join(dir, "v20.db")
  const v21File = join(dir, "v21.db")
  try {
    const nodes: TestNode[] = [
      {
        id: NodeId.make(0),
        parent: null,
        input: { text: "" },
        reply: [{ type: "text", text: "雨夜开场，竹林深处。" }],
      },
      {
        id: NodeId.make(1),
        parent: NodeId.make(0),
        input: { text: "", note: "" }, // empty note still counts as a turn
        reply: [
          { type: "text", text: "第一段" },
          { type: "reasoning", text: "隐藏推理不应该被搜到" },
          { type: "text", text: "无缝拼接" },
        ],
      },
      {
        id: NodeId.make(2),
        parent: NodeId.make(1),
        input: { text: "", invoke: ["pack:p/guide"] }, // invoke-only turn
        reply: [{ type: "text", text: '她说："hello *world* OR NEAR"\n下一行 😀a' }],
      },
      {
        id: NodeId.make(3),
        parent: NodeId.make(2),
        input: { text: "Ärger im İstanbul", note: "Before\u0000AfterHello" },
        reply: [{ type: "text", text: "主干终点" }],
      },
      {
        id: NodeId.make(4),
        parent: NodeId.make(2), // off-branch swipe sibling of node 3
        input: { text: "废弃分支专属长词" },
        reply: [{ type: "text", text: "不会出现在主干搜索里" }],
      },
    ]

    // 1. Live v21 database via store.write
    const live = open(v21File)
    const liveStory = live.stories.create(CardId.make("wuxia"))
    const h = L.hold(live.store<TestNode>(liveStory))
    for (const n of nodes) {
      const { id: _id, ...body } = n
      h.commit(L.add(h.log, body))
    }
    h.commit(L.checkout(h.log, NodeId.make(3)))
    live.close()

    // 2. Clean v20 fixture: no node_text, no node_fts, no triggers, user_version = 20
    open(v20File).close()
    const raw = new Database(v20File)
    raw.exec(`
      pragma foreign_keys = on;
      drop trigger if exists node_text_ai;
      drop trigger if exists node_text_ad;
      drop trigger if exists node_text_au;
      drop table if exists node_fts;
      drop table if exists node_text;
      alter table story drop column policy; alter table story drop column budget;
      pragma user_version = 20;
    `)
    raw.query("insert into story (id, card, head, next, updated, turns) values (1, 'wuxia', 3, 5, 1, 3)").run()
    for (const n of nodes) {
      raw.query("insert into node (story, id, parent, json) values (1, ?, ?, ?)").run(n.id, n.parent, JSON.stringify(n))
    }
    raw.close()

    // Upgrade v20 → v21 on open
    const upgraded = open(v20File)
    const liveCheck = open(v21File)
    try {
      assert.deepEqual(readNodeText(v20File), readNodeText(v21File))
      checkFtsIntegrity(v20File)
      checkFtsIntegrity(v21File)

      const queries = [
        "竹林深处", // >=3 CJK via FTS5
        "雨夜", // 2 CJK via instr scan
        "段无缝", // cross-segment prose across skipped reasoning
        "隐藏推理", // reasoning-only must not match
        "废弃分支专属长词", // off-branch swipe must not match
        "Ärger", // ASCII-only fold matches exact non-ASCII case
        "ärger", // non-ASCII lowercase must NOT match Ärger
        '"hello *world* OR NEAR"', // FTS special syntax & quotes
        "😀a", // UTF-16 length 3, but 2 Unicode code points -> instr scan
        "Before\u0000AfterHello", // NUL byte -> instr scan without error
      ]
      for (const q of queries) {
        assert.deepEqual(upgraded.stories.search(undefined, q), liveCheck.stories.search(undefined, q), `query=${q}`)
      }

      const sid = StoryId.make(1)
      assert.deepEqual(upgraded.stories.search(undefined, "竹林深处"), [
        { id: sid, turn: 0, kind: "reply", text: "雨夜开场，竹林深处。", count: 1 },
      ])
      assert.deepEqual(upgraded.stories.search(undefined, "段无缝"), [
        { id: sid, turn: 1, kind: "reply", text: "第一段无缝拼接", count: 1 },
      ])
      assert.deepEqual(upgraded.stories.search(undefined, "隐藏推理"), [])
      assert.deepEqual(upgraded.stories.search(undefined, "废弃分支专属长词"), [])
      assert.deepEqual(upgraded.stories.search(undefined, "Ärger"), [
        { id: sid, turn: 3, kind: "input", text: "Ärger im İstanbul", count: 1 },
      ])
      assert.deepEqual(upgraded.stories.search(undefined, "ärger"), [])
      assert.deepEqual(upgraded.stories.search(undefined, "😀a"), [
        { id: sid, turn: 2, kind: "reply", text: '…说："hello *world* OR NEAR"\n下一行 😀a', count: 1 },
      ])
      assert.deepEqual(upgraded.stories.search(undefined, "Before\u0000AfterHello"), [
        { id: sid, turn: 3, kind: "note", text: "Before\u0000AfterHello", count: 1 },
      ])
    } finally {
      upgraded.close()
      liveCheck.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("search index stays consistent across amend, checkout, drop, story delete, and card delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-search-life-"))
  const file = join(dir, "tavern.db")
  try {
    const data = open(file)
    try {
      const s1 = data.stories.create(CardId.make("c1"))
      const h1 = L.hold(data.store<TestNode>(s1))
      h1.commit(L.add(h1.log, { parent: null, input: { text: "" }, reply: [{ type: "text", text: "她走入客栈。" }] }))
      h1.commit(
        L.add(h1.log, {
          parent: NodeId.make(0),
          input: { text: "询问她", note: "她低声道" },
          reply: [{ type: "text", text: "初版正文" }],
        }),
      )
      h1.commit(
        L.add(h1.log, {
          parent: NodeId.make(0),
          input: { text: "另一分支" },
          reply: [{ type: "text", text: "分支独有长词" }],
        }),
      )

      // Currently on branch 2: node 1 is off-branch
      assert.deepEqual(data.stories.search(undefined, "初版正文"), [])
      assert.equal(data.stories.search(undefined, "分支独有长词")[0]?.turn, 1)

      // Checkout back to branch 1
      h1.commit(L.checkout(h1.log, NodeId.make(1)))
      assert.equal(data.stories.search(undefined, "初版正文")[0]?.turn, 1)
      assert.deepEqual(data.stories.search(undefined, "分支独有长词"), [])

      // Common single CJK char hits both node 0 (reply) and node 1 (input > note) -> 1 aggregated row
      assert.deepEqual(data.stories.search(undefined, "她"), [
        { id: s1, turn: 0, kind: "reply", text: "她走入客栈。", count: 2 },
      ])

      // Metadata-only amendment (no text/note/prose change)
      h1.commit(L.amend(h1.log, NodeId.make(1), { stages: { record: { status: "committed" } } }))
      assert.equal(data.stories.search(undefined, "初版正文")[0]?.turn, 1)
      checkFtsIntegrity(file)

      // Prose amendment updates index
      h1.commit(L.amend(h1.log, NodeId.make(1), { reply: [{ type: "text", text: "修订后的正文" }] }))
      assert.deepEqual(data.stories.search(undefined, "初版正文"), [])
      assert.equal(data.stories.search(undefined, "修订后的正文")[0]?.turn, 1)
      checkFtsIntegrity(file)

      // Long repetitive query (>32 code points): FTS5 recalls by prefix, instr verifies the full needle
      const prefix = "x".repeat(40)
      h1.commit(L.amend(h1.log, NodeId.make(1), { reply: [{ type: "text", text: `${prefix}TAIL-MATCH` }] }))
      assert.equal(data.stories.search("c1", `${prefix}TAIL-MATCH`)[0]?.turn, 1)
      assert.deepEqual(data.stories.search("c1", `${prefix}TAIL-OTHER`), [])
      checkFtsIntegrity(file)

      // Drop node 2 (off-branch)
      h1.commit(L.drop(h1.log, NodeId.make(2)))
      checkFtsIntegrity(file)

      // Second story on another card, then delete story and card
      const s2 = data.stories.create(CardId.make("c2"))
      const h2 = L.hold(data.store<TestNode>(s2))
      h2.commit(L.add(h2.log, { parent: null, input: { text: "她来了" }, reply: [{ type: "text", text: "第二故事" }] }))
      assert.equal(data.stories.search(undefined, "她").length, 2)

      data.stories.del(s1)
      assert.deepEqual(
        data.stories.search(undefined, "她").map((x) => x.id),
        [s2],
      )
      checkFtsIntegrity(file)

      data.cards.del("c2")
      assert.deepEqual(data.stories.search(undefined, "她"), [])
      assert.equal(readNodeText(file).length, 0)
      checkFtsIntegrity(file)
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("v32 → v33: a node's told lines join its search text as a live write reads them, and the index finds a step with no prose", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-search-v33-"))
  const file = join(dir, "tavern.db")
  const text = (s: string) => [{ type: "text", text: s }]
  const act = (narrative: string[]) => ({ kind: "act", seed: 1, type: "step", patches: [], events: [], narrative })
  const nodes = [
    { id: 0, parent: null, input: { text: "" }, end: "end", reply: text("Opening.") },
    // prose: its pre's and acts' narrative are told, its facts stand in the prose
    {
      id: 1,
      parent: 0,
      input: { text: "go" },
      pre: { patches: [], events: [], narrative: ["The planks hold."] },
      facts: "Crossed.",
      amendments: [act(["A gull lands."]), { kind: "setField", patches: [] }],
      end: "end",
      reply: text("You go."),
    },
    // no prose: its facts (trimmed) are its scene, then its acts
    {
      id: 2,
      parent: 1,
      input: { text: "" },
      facts: "  The tide turns.\n",
      amendments: [act(["Fog.", "雾起"])],
      end: "end",
      reply: [],
    },
    // prose of nothing but an ideographic space is no prose, as JavaScript's trim reads it
    { id: 3, parent: 2, input: { text: "" }, facts: "Rain.", end: "end", reply: text("\u3000") },
    { id: 4, parent: 3, input: { text: "wait" }, end: "end", reply: text("Nothing.") },
  ]
  try {
    open(file).close()
    const db = new Database(file)
    // the library as v32 left it: no told column, the index over three
    db.exec(`drop trigger node_text_ai; drop trigger node_text_ad; drop trigger node_text_au; drop table node_fts;
      alter table node_text drop column told; alter table story drop column policy; alter table story drop column budget;
      alter table story add column dreaming integer; pragma user_version = 32`)
    db.prepare("insert into story (id, card, head, next, updated, turns) values (1, 'c1', 4, 5, 1, 2)").run()
    for (const n of nodes)
      db.prepare("insert into node (story, id, parent, json) values (1, ?, ?, ?)").run(
        n.id,
        n.parent,
        JSON.stringify(n),
      )
    db.exec(migrateNodeSearch)
    db.close()

    const data = open(file)
    try {
      const raw = new Database(file)
      try {
        assert.equal(raw.query("pragma user_version").values()[0][0], 33)
        const rows = raw
          .query(
            "select t.told, n.json from node_text t join node n on n.story = t.story and n.id = t.node order by t.node",
          )
          .all() as { told: string; json: string }[]
        assert.deepEqual(
          rows.map((r) => r.told),
          rows.map((r) => historyOf(JSON.parse(r.json) as Turn).told.join("\n")),
        )
        assert.deepEqual(
          rows.map((r) => r.told),
          ["", "The planks hold.\nA gull lands.", "The tide turns.\nFog.\n雾起", "Rain.", ""],
        )
      } finally {
        raw.close()
      }
      checkFtsIntegrity(file)
      assert.deepEqual(data.stories.search(undefined, "tide turns"), [
        { id: StoryId.make(1), turn: 1, kind: "told", text: "The tide turns.\nFog.\n雾起", count: 1 },
      ])
      assert.deepEqual(
        data.stories.search(undefined, "雾").map((h) => h.kind),
        ["told"],
      )
      assert.deepEqual(data.stories.search(undefined, "Crossed"), [])
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
