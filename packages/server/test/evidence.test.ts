import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { createMemoryEvidencePort } from "@effect-tavern/runtime/src/context-engine/memory-port.ts"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { open } from "../src/data.ts"
import { openSqlite } from "../src/sqlite.ts"
import { latest } from "../src/sqlite-schema.ts"

const makeTurn = (id: number, parent: number | null, text: string, prose: string, note?: string): Turn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  seed: id,
  input: { text, ...(note !== undefined && { note }) },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: prose }],
  theaters: {},
})

const stubFacets = {
  hasPlayerCharacter: false,
  fields: false,
  logic: false,
  theaters: false,
  lore: false,
  openings: false,
  tokens: 0,
}

const stubCard = (id: CardId, title: string): Card => ({
  id,
  title,
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
})

const writeTree = (data: ReturnType<typeof open>, cardId: CardId, turns: readonly Turn[], head: NodeId) => {
  const storyId = data.stories.create(cardId)
  const store = data.store<Turn>(storyId)
  let log = Log.of<Turn>()
  for (const t of turns) {
    const [nextLog, change] = Log.add(log, t)
    log = nextLog
    store.write(change, log)
  }
  if (log.head !== head) {
    const [nextLog, change] = Log.checkout(log, head)
    log = nextLog
    store.write(change, log)
  }
  return storyId
}

test("SQLite StoryEvidencePort isolates by (storyId, anchorNodeId) with FTS5 & short queries, cursor and 32 KiB cap", () => {
  const data = open(":memory:")
  try {
    const cardId = CardId.make("c-evidence")
    data.cards.put(stubCard(cardId, "Evidence"), stubFacets, { via: "file" })

    const turnsA: Turn[] = [
      makeTurn(0, null, "", "雾港码头起雾了。"),
      makeTurn(1, 0, "检查黄铜打火机", "打火机上刻着一只乌鸦。"),
      makeTurn(2, 1, "去七号码头找艾琳娜", "艾琳娜低声提到了旧船坞账本。", "暗线提示"),
      makeTurn(3, 2, "追问乌鸦徽记", "乌鸦属于旧码头行会。"),
      makeTurn(4, 1, "留在酒馆", "酒保说地窖门上有猩红火漆。"),
      makeTurn(5, 4, "推开地窖门", "里面摆着猩红火漆和黄铜打火机。"),
    ]
    const story1 = writeTree(data, cardId, turnsA, NodeId.make(5))
    // Second story with same keywords must never leak into story1
    writeTree(data, cardId, [makeTurn(0, null, "乌鸦", "另一个故事的乌鸦与猩红火漆")], NodeId.make(0))

    const port = data.evidence(story1)

    // Branch A (anchor = 3) must NOT see Branch B (nodes 4, 5) even though story.head = 5
    const cross = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "猩红火漆" })
    assert.equal(cross.hits.length, 0)

    // FTS5 trigram (>=3 codepoints) on Branch A
    const ftsA = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "旧码头行会" })
    assert.deepEqual(
      ftsA.hits.map((h) => ({ nodeId: h.nodeId, turn: h.turn, kind: h.kind })),
      [{ nodeId: NodeId.make(3), turn: 3, kind: "reply" }],
    )

    // Short query (<3 codepoints) fallback on Branch A
    const shortA = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "乌鸦" })
    assert.deepEqual(
      shortA.hits.map((h) => h.nodeId),
      [NodeId.make(3), NodeId.make(1)],
    )

    // Pagination + anchor mismatch check
    const page1 = port.searchHistory({ anchorNodeId: NodeId.make(3), query: "乌鸦", limit: 1 })
    assert.equal(page1.hits.length, 1)
    assert.equal(page1.hits[0].nodeId, NodeId.make(3))
    assert.ok(page1.nextCursor)
    assert.throws(
      () => port.searchHistory({ anchorNodeId: NodeId.make(5), query: "乌鸦", cursor: page1.nextCursor }),
      /anchor mismatch/,
    )
    const page2 = port.searchHistory({
      anchorNodeId: NodeId.make(3),
      query: "乌鸦",
      limit: 1,
      cursor: page1.nextCursor,
    })
    assert.deepEqual(
      page2.hits.map((h) => h.nodeId),
      [NodeId.make(1)],
    )

    // readHistoryWindow refuses off-branch node 4 when anchored at 3
    const offBranchWin = port.readHistoryWindow({
      anchorNodeId: NodeId.make(3),
      aroundNodeId: NodeId.make(4),
      before: 2,
      after: 2,
    })
    assert.equal(offBranchWin.turns.length, 0)

    // readHistoryWindow on Branch A preserves note and chronological order
    const winA = port.readHistoryWindow({
      anchorNodeId: NodeId.make(3),
      aroundNodeId: NodeId.make(2),
      before: 1,
      after: 1,
    })
    assert.deepEqual(
      winA.turns.map((t) => ({ nodeId: t.nodeId, turn: t.turn, note: t.note })),
      [
        { nodeId: NodeId.make(1), turn: 1, note: undefined },
        { nodeId: NodeId.make(2), turn: 2, note: "暗线提示" },
        { nodeId: NodeId.make(3), turn: 3, note: undefined },
      ],
    )

    // Byte cap enforcement (<= 32 KiB)
    const bigTurns: Turn[] = [makeTurn(0, null, "", "Start")]
    for (let i = 1; i <= 10; i++) {
      bigTurns.push(makeTurn(i, i - 1, `Turn ${i}`, `Prose ${i}: ${"z".repeat(6000)}`))
    }
    const bigStory = writeTree(data, cardId, bigTurns, NodeId.make(10))
    const bigWin = data.evidence(bigStory).readHistoryWindow({
      anchorNodeId: NodeId.make(10),
      aroundNodeId: NodeId.make(5),
      before: 10,
      after: 10,
      maxBytes: 256 * 1024,
    })
    assert.equal(bigWin.truncated, true)
    assert.ok(utf8Bytes(JSON.stringify(bigWin)) <= MAX_EVIDENCE_BYTES + 256)
  } finally {
    data.close()
  }
})

test("a history window carries what each turn told, from SQLite as from memory, as the model transcript does", () => {
  const data = open(":memory:")
  try {
    const cardId = CardId.make("c-told")
    data.cards.put(stubCard(cardId, "Told"), stubFacets, { via: "file" })
    const act = (narrative: string[]) => ({
      kind: "act" as const,
      seed: 1,
      type: "step",
      patches: [],
      events: [],
      narrative,
    })
    const turns: Turn[] = [
      makeTurn(0, null, "", "The bridge."),
      // prose: what its action told before it and the acts after it; its facts stand in the prose
      {
        ...makeTurn(1, 0, "Cross", "You cross."),
        pre: { patches: [], events: [], narrative: ["The planks hold."] },
        facts: "Crossed.",
        amendments: [act(["A gull lands."]), { kind: "setField", patches: [] }],
      },
      // no prose: its facts are its scene
      {
        ...makeTurn(2, 1, "", ""),
        reply: [],
        proseStatus: "omitted",
        facts: "The tide turns.",
        amendments: [act(["Fog."])],
      },
      // a purely internal step tells nothing
      { ...makeTurn(3, 2, "", ""), reply: [], proseStatus: "omitted" },
    ]
    const story = writeTree(data, cardId, turns, NodeId.make(3))
    const req = { anchorNodeId: NodeId.make(3), aroundNodeId: NodeId.make(2), before: 2, after: 1 }
    const fromSqlite = data.evidence(story).readHistoryWindow(req)
    const fromMemory = createMemoryEvidencePort(() =>
      Log.of<Turn>({ nodes: turns, head: NodeId.make(3) }),
    ).readHistoryWindow(req)
    assert.deepEqual(
      fromSqlite.turns.map((t) => [Number(t.nodeId), t.told]),
      [
        [0, undefined],
        [1, ["The planks hold.", "A gull lands."]],
        [2, ["The tide turns.", "Fog."]],
        [3, undefined],
      ],
    )
    assert.deepEqual(fromSqlite.turns, fromMemory.turns)
  } finally {
    data.close()
  }
})

test("history search reads what a turn told, from SQLite as from memory, and the stories' search finds a step with no prose", () => {
  const data = open(":memory:")
  try {
    const cardId = CardId.make("c-told-search")
    data.cards.put(stubCard(cardId, "Told"), stubFacets, { via: "file" })
    const act = (narrative: string[]) => ({
      kind: "act" as const,
      seed: 1,
      type: "step",
      patches: [],
      events: [],
      narrative,
    })
    const turns: Turn[] = [
      makeTurn(0, null, "", "The bridge."),
      {
        ...makeTurn(1, 0, "Cross", "You cross."),
        pre: { patches: [], events: [], narrative: ["The planks hold."] },
        facts: "Crossed over.",
        amendments: [act(["A gull lands."])],
      },
      // no prose: what it told is all there is of it
      {
        ...makeTurn(2, 1, "", ""),
        reply: [],
        proseStatus: "omitted",
        facts: "The tide turns.",
        amendments: [act(["起雾了。"])],
      },
      { ...makeTurn(3, 2, "", ""), reply: [], proseStatus: "omitted" },
    ]
    const story = writeTree(data, cardId, turns, NodeId.make(3))
    const memory = createMemoryEvidencePort(() => Log.of<Turn>({ nodes: turns, head: NodeId.make(3) }))
    const search = (query: string) => {
      const req = { anchorNodeId: NodeId.make(3), query }
      const fromSqlite = data.evidence(story).searchHistory(req)
      assert.deepEqual(fromSqlite, memory.searchHistory(req), query)
      return fromSqlite.hits.map((h) => [Number(h.nodeId), h.kind, h.snippet])
    }
    assert.deepEqual(search("tide"), [[2, "told", "The tide turns.\n起雾了。"]])
    assert.deepEqual(search("起雾"), [[2, "told", "The tide turns.\n起雾了。"]]) // a short query scans
    // every term in one field or across them: the snippet from the first that holds them all
    assert.deepEqual(search("planks gull"), [[1, "told", "The planks hold.\nA gull lands."]])
    assert.deepEqual(search("cross planks"), [[1, "input", "Cross"]])
    // facts beside prose are the prose's: not told, not found
    assert.deepEqual(search("over"), [])
    const hits = data.stories.search(cardId, "tide")
    assert.deepEqual(
      hits.map(({ kind, text, count }) => [kind, text, count]),
      [["told", "The tide turns.\n起雾了。", 1]],
    )
    assert.deepEqual(
      data.stories.search(cardId, "雾").map((h) => h.kind),
      ["told"],
    )
  } finally {
    data.close()
  }
})

test("SQLite v25 migration strips residual memory: resources from node deliveries and input.invoke", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v25-"))
  const file = join(dir, "library.db")
  try {
    const initial = openSqlite(file)
    const cardId = CardId.make("c-v25")
    initial.cards.put(stubCard(cardId, "Legacy"), stubFacets, { via: "file" })
    const storyId = initial.stories.create(cardId)
    initial.close()

    const rawDb = new Database(file)
    const legacyNode = {
      id: 0,
      parent: null,
      seed: 1,
      input: { text: "hi", invoke: ["card:keep", "memory:people/e1"] },
      deliveries: [
        { resourceId: "card:keep", revision: "1", title: "Keep", text: "ok", source: "card", residency: "window" },
        {
          resourceId: "memory:people/e1",
          revision: "2",
          title: "Old",
          text: "gone",
          source: "memory",
          residency: "window",
        },
      ],
      read: [],
      proseStatus: "generated",
      reply: [{ type: "text", text: "hello" }],
      theaters: {},
    }
    rawDb
      .query("insert into node (story, id, parent, json) values (?, ?, ?, ?)")
      .run(storyId, 0, null, JSON.stringify(legacyNode))
    rawDb.exec("alter table story drop column policy; pragma user_version = 24")
    rawDb.close()

    // Re-open to trigger v25 migration
    const upgraded = openSqlite(file)
    try {
      const snap = upgraded.store<Turn>(storyId).read()!
      assert.equal(snap.nodes.length, 1)
      assert.deepEqual(snap.nodes[0].deliveries, [legacyNode.deliveries[0]])
      assert.deepEqual(snap.nodes[0].input.invoke, ["card:keep"])
    } finally {
      upgraded.close()
    }
    const checkDb = new Database(file)
    assert.equal(checkDb.query("pragma user_version").values()[0][0], latest)
    checkDb.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const word = Arbitrary.schema(Schema.Literals(["Elena", "艾琳娜", "打火机", "雾", "🌊", "a%_", "it's", "黄铜 "]))
const fieldText = Arbitrary.map(Arbitrary.array(word, { maxLength: 60 }), (words) => words.join(""))

it.prop(
  "SQLite and memory answer every multi-term query alike, page by page",
  {
    nodes: Arbitrary.array(Arbitrary.all({ text: fieldText, note: fieldText, prose: fieldText }), {
      minLength: 1,
      maxLength: 6,
    }),
    words: Arbitrary.array(word, { minLength: 1, maxLength: 4 }),
    quoted: Schema.Boolean,
  },
  ({ nodes, words, quoted }) => {
    const data = open(":memory:")
    try {
      const cardId = CardId.make("parity")
      data.cards.put(stubCard(cardId, "Parity"), stubFacets, { via: "file" })
      const turns = nodes.map((n, i) => makeTurn(i, i ? i - 1 : null, n.text, n.prose, n.note))
      const anchorNodeId = NodeId.make(turns.length - 1)
      const sqlite = data.evidence(writeTree(data, cardId, turns, anchorNodeId))
      const memory = createMemoryEvidencePort(() => Log.of<Turn>({ nodes: turns, head: anchorNodeId }))
      const query = quoted ? `"${words.join("")}"` : words.join(" ")
      let cursor: string | undefined
      do {
        const ask = { anchorNodeId, query, limit: 2, cursor }
        const got = sqlite.searchHistory(ask)
        assert.deepEqual(got, memory.searchHistory(ask))
        cursor = got.nextCursor
      } while (cursor)
    } finally {
      data.close()
    }
  },
)

test("SQLite and memory evidence share snippet boundaries, turn numbering and safe cursor checks", () => {
  const data = open(":memory:")
  try {
    const cardId = CardId.make("snippet-parity")
    data.cards.put(stubCard(cardId, "Snippets"), stubFacets, { via: "file" })
    const turns = [
      makeTurn(0, null, "", "needle" + "a".repeat(130)),
      makeTurn(1, 0, "", "b".repeat(200) + "needle"),
      makeTurn(2, 1, "", "c".repeat(200) + "needle" + "d".repeat(200), ""),
    ]
    const story = writeTree(data, cardId, turns, NodeId.make(2))
    let log = Log.of<Turn>()
    for (const turn of turns) [log] = Log.add(log, turn)
    const memory = createMemoryEvidencePort(() => log)
    const sqlite = data.evidence(story)
    const query = { anchorNodeId: NodeId.make(2), query: "needle" }
    assert.deepEqual(sqlite.searchHistory(query), memory.searchHistory(query))
  } finally {
    data.close()
  }
})
