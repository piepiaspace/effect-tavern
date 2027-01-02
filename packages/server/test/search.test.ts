import { extractSnippet, foldAscii } from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import {
  extractNodeText,
  ftsRecallPhrase,
  ftsRecallQuery,
  MAX_FTS_PHRASES,
  SEARCH_LIMIT,
  searchStories,
} from "../src/sqlite-search.ts"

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

test("a chat turn is found by every line the player put in it, never by its reasoning, its tools or an attachment", () => {
  const put = (mode: string, text: string, more: object = {}) => ({ mode, input: { text, ...more } })
  const got = extractNodeText({
    input: { text: "改第三章" },
    steps: [
      {
        parts: [
          { type: "reasoning", text: "暗自盘算" },
          { type: "text", text: "在改。" },
          { type: "tool-call", call: { name: "drafts.edit", input: { text: "入参" }, output: "回执" } },
        ],
      },
      {
        inputs: [
          put("steer", "先别动灯塔守则", { attachments: [{ name: "tide.txt", text: "附件正文" }] }),
          put("steer", " "),
        ],
        parts: [{ type: "text", text: "停下。" }],
      },
      { inputs: [put("followUp", "再补一段潮汐表")], parts: [] },
    ],
  })
  assert.deepEqual(got, {
    text: "改第三章\n先别动灯塔守则\n再补一段潮汐表",
    note: "",
    prose: "在改。\n\n停下。",
    told: "",
    isTurn: 1,
  })
  // an opening of attachments alone leaves no blank line before what was steered in
  assert.equal(
    extractNodeText({ input: { text: "" }, steps: [{ inputs: [put("steer", "停")], parts: [] }] }).text,
    "停",
  )
})

test("SQL snippet slicing matches extractSnippet across boundaries, surrogate pairs, case folding, and field priority", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-search-snippet-"))
  const file = join(dir, "tavern.db")
  try {
    const data = open(file)
    try {
      const cases = [
        // exact 30-before / 90-after boundaries (no ellipsis) vs 31 / 91 (with ellipsis)
        { field: `${"a".repeat(30)}KEY${"b".repeat(90)}`, q: "key" },
        { field: `${"a".repeat(31)}KEY${"b".repeat(91)}`, q: "key" },
        { field: `${"a".repeat(31)}灯${"b".repeat(91)}`, q: "灯" },
        // surrogate pairs must never be split and count as 1 code point each
        { field: `${"😀".repeat(31)}Lantern${"🌊".repeat(91)}`, q: "LANTERN" },
        { field: `${"😀".repeat(30)}雾${"🌊".repeat(90)}`, q: "雾" },
        { field: `${"😀".repeat(35)}雾${"🌊".repeat(95)}`, q: "雾" },
      ]
      for (const { field, q } of cases) {
        const s = data.stories.create(CardId.make("c-snip"))
        const h = L.hold(data.store<TestNode>(s))
        h.commit(L.add(h.log, { parent: null, input: { text: "" }, reply: [{ type: "text", text: field }] }))
        const hits = data.stories.search("c-snip", q)
        assert.equal(hits.length, 1)
        assert.equal(hits[0].text, extractSnippet(field, foldAscii(q), 30, 90))
        data.stories.del(s)
      }

      // Field priority: input > note > reply > told, and earliest hit node (min(id)) with exact turn and count
      const s = data.stories.create(CardId.make("c-prio"))
      const h = L.hold(data.store<TestNode>(s))
      h.commit(L.add(h.log, { parent: null, input: { text: "" }, reply: [{ type: "text", text: "opening scene" }] }))
      h.commit(
        L.add(h.log, {
          parent: NodeId.make(0),
          input: { text: "first turn", note: "note-token and shared-token" },
          reply: [{ type: "text", text: "reply-token and shared-token" }],
        }),
      )
      h.commit(
        L.add(h.log, {
          parent: NodeId.make(1),
          input: { text: "shared-token in input" },
          reply: [{ type: "text", text: "later reply" }],
        }),
      )
      // Off-branch sibling under node 0 with higher id should be excluded
      h.commit(
        L.add(h.log, {
          parent: NodeId.make(0),
          input: { text: "offbranch-only shared-token" },
          reply: [{ type: "text", text: "offbranch prose" }],
        }),
      )
      h.commit(L.checkout(h.log, NodeId.make(2)))

      assert.deepEqual(data.stories.search("c-prio", "offbranch-only"), [])
      assert.deepEqual(data.stories.search("c-prio", "shared-token"), [
        { id: s, turn: 1, kind: "note", text: "note-token and shared-token", count: 2 },
      ])
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("search enforces recency order, result limit, card scoping, and bounded SQLite payload size", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-search-limit-"))
  const file = join(dir, "tavern.db")
  try {
    const data = open(file)
    const blob = "x".repeat(4000)
    const total = SEARCH_LIMIT + 15
    const ids: number[] = []
    try {
      for (let i = 0; i < total; i++) {
        const card = CardId.make(i % 3 === 0 ? "card-a" : "card-b")
        const s = data.stories.create(card)
        ids.push(s)
        const h = L.hold(data.store<TestNode>(s))
        h.commit(
          L.add(h.log, {
            parent: null,
            input: { text: "" },
            reply: [{ type: "text", text: `${blob}beacon灯${blob}` }],
          }),
        )
      }
    } finally {
      data.close()
    }

    const db = new Database(file)
    try {
      // Spread updated timestamps deterministically so recency order is strictly reverse of story id
      for (let i = 0; i < ids.length; i++) {
        db.query("update story set updated = ?1 where id = ?2").run(1000 + i, ids[i])
      }

      // Instrument db.query to verify raw SQLite JSON payload never carries full prose blobs
      const origQuery = db.query.bind(db)
      let lastRawBytes = 0
      ;(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
        const stmt = origQuery(sql)
        const origAll = stmt.all.bind(stmt)
        stmt.all = (...args: unknown[]) => {
          const rows = origAll(...(args as []))
          lastRawBytes = Buffer.byteLength(JSON.stringify(rows), "utf8")
          return rows
        }
        return stmt
      }) as typeof db.query

      const ftsAll = searchStories(db, { kind: "story" }, "beacon")
      assert.equal(ftsAll.length, SEARCH_LIMIT)
      assert.deepEqual(
        ftsAll.slice(0, 3).map((h) => h.id),
        ids.slice(-3).reverse(),
      )
      assert.ok(lastRawBytes < 20_000, `expected bounded FTS payload, got ${lastRawBytes} bytes`)

      const shortAll = searchStories(db, { kind: "story" }, "灯")
      assert.equal(shortAll.length, SEARCH_LIMIT)
      assert.deepEqual(
        shortAll.slice(0, 3).map((h) => h.id),
        ids.slice(-3).reverse(),
      )
      assert.ok(lastRawBytes < 20_000, `expected bounded short payload, got ${lastRawBytes} bytes`)

      // Card scoping returns only stories for card-a
      const expectedCardA = ids.filter((_, i) => i % 3 === 0).reverse()
      const ftsCard = searchStories(db, { kind: "story", card: "card-a" }, "beacon")
      const shortCard = searchStories(db, { kind: "story", card: "card-a" }, "灯")
      assert.deepEqual(
        ftsCard.map((h) => h.id),
        expectedCardA,
      )
      assert.deepEqual(
        shortCard.map((h) => h.id),
        expectedCardA,
      )
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ftsRecallQuery filters ineligible terms, joins phrases with AND, and caps at MAX_FTS_PHRASES", () => {
  assert.equal(ftsRecallPhrase("ab"), null)
  assert.equal(ftsRecallPhrase("ab\0cd"), null)
  assert.equal(ftsRecallPhrase('say "hi"'), '"say ""hi"""')

  assert.equal(ftsRecallQuery([]), null)
  assert.equal(ftsRecallQuery(["a", "bb", "x\0yz"]), null)
  assert.equal(ftsRecallQuery(["a", "alpha", "bb", "beta"]), '"alpha" AND "beta"')

  const terms = Array.from({ length: MAX_FTS_PHRASES + 3 }, (_, i) => `term${i}`)
  const expected = terms
    .slice(0, MAX_FTS_PHRASES)
    .map((t) => `"${t}"`)
    .join(" AND ")
  assert.equal(ftsRecallQuery(terms), expected)
})
