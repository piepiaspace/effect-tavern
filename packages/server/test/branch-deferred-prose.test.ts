import assert from "node:assert/strict"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { createMemoryEvidencePort } from "@effect-tavern/runtime/src/context-engine/memory-port.ts"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { openSqlite } from "../src/sqlite.ts"

const stubCard = (id: CardId, title: string): Card => ({
  id,
  title,
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
})

const stubFacets = {
  fields: false,
  logic: false,
  theaters: false,
  lore: false,
  openings: false,
  tokens: 0,
}

const storyTurn = (
  id: number,
  parent: number | null,
  text: string,
  prose: string,
  extra?: Partial<Turn> & { note?: string },
): Turn => {
  const { note, ...rest } = extra ?? {}
  return {
    id: NodeId.make(id),
    parent: parent === null ? null : NodeId.make(parent),
    seed: id,
    input: { text, ...(note !== undefined && { note }) },
    deliveries: [],
    read: [],
    proseStatus: prose ? "generated" : "omitted",
    reply: prose ? [{ type: "text", text: prose }] : [],
    theaters: {},
    ...rest,
  }
}

const chatTurn = (
  id: number,
  parent: number | null,
  text: string,
  prose: string,
  extra?: Partial<ChatTurn>,
): ChatTurn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text },
  status: "generated",
  steps: prose ? [{ parts: [{ type: "text", text: prose }] }] : [],
  ...extra,
})

const extractOrderedCte = (sql: string): string => {
  const match = /\bordered\s+as\s*\(([\s\S]*?)\)\s*,/i.exec(sql)
  assert.ok(match, `expected ordered CTE in SQL:\n${sql}`)
  return match[1]
}

test("deferred prose joins preserve story & chat branch isolation, blank-prose masking, and memory parity", () => {
  const data = open(":memory:")
  try {
    const cardId = CardId.make("deferred-parity")
    data.cards.put(stubCard(cardId, "Deferred Parity"), stubFacets, { via: "file" })

    const turns: Turn[] = [
      storyTurn(0, null, "", "Opening harbor fog."),
      storyTurn(1, 0, "Inspect brass lantern", "A crow is etched on the brass lantern.", { note: "hidden clue" }),
      // Failed turn with blank prose: input & note must be masked out
      storyTurn(2, 1, "Unnarrated brass lantern intent", "", { proseStatus: "failed", note: "masked note" }),
      // Silent step with told lines
      storyTurn(3, 2, "", "", {
        pre: { patches: [], events: [], narrative: ["The bell tolls three times."] },
        facts: "The brass key rests in the well.",
      }),
      storyTurn(4, 3, "Descend the well", "Cold water surrounds the brass key."),
      // Off-branch sibling under node 1
      storyTurn(5, 1, "Leave the harbor", "Crimson wax seals the cellar door."),
    ]
    const storyId = data.stories.create(cardId)
    const store = data.store<Turn>(storyId)
    let log = Log.of<Turn>()
    for (const t of turns) {
      const [next, change] = Log.add(log, t)
      log = next
      store.write(change, log)
    }

    const sqlite = data.evidence(storyId)
    const memory = createMemoryEvidencePort(() => log)
    const anchor = NodeId.make(4)

    for (const ask of [
      { anchorNodeId: anchor, query: "brass" },
      { anchorNodeId: anchor, query: "brass", fromNodeId: NodeId.make(2) },
      { anchorNodeId: anchor, query: "brass", excludeNodeIds: [NodeId.make(4)] },
      { anchorNodeId: anchor, query: "hidden clue", excludePlayerNotes: false },
      { anchorNodeId: anchor, query: "hidden clue", excludePlayerNotes: true },
      { anchorNodeId: anchor, query: "masked note" },
      { anchorNodeId: anchor, query: "crimson wax" },
      { anchorNodeId: anchor, query: "el" }, // short (<3 codepoints) non-FTS path
    ]) {
      assert.deepEqual(sqlite.searchHistory(ask), memory.searchHistory(ask), JSON.stringify(ask))
    }

    for (const ask of [
      { anchorNodeId: anchor, aroundNodeId: NodeId.make(2), before: 2, after: 2 },
      { anchorNodeId: anchor, aroundNodeId: NodeId.make(2), before: 2, after: 2, fromNodeId: NodeId.make(2) },
      { anchorNodeId: anchor, aroundNodeId: NodeId.make(5), before: 1, after: 1 }, // off-branch around
    ]) {
      assert.deepEqual(sqlite.readHistoryWindow(ask), memory.readHistoryWindow(ask), JSON.stringify(ask))
    }
  } finally {
    data.close()
  }
})

test("EXPLAIN QUERY PLAN confirms ordered CTE projects no prose columns and windowed joins stay indexed", () => {
  const captured = new Map<string, { sql: string; plan: string[] }>()
  const origDesc = Object.getOwnPropertyDescriptor(Database.prototype, "query")!
  const origQuery = origDesc.value as (this: Database, sql: string) => ReturnType<Database["query"]>
  Database.prototype.query = function (this: Database, sql: string) {
    if (typeof sql === "string" && sql.includes("with recursive")) {
      const tag = sql.includes("before_told")
        ? "BRANCH_WINDOW_SQL"
        : sql.includes("node_json")
          ? "READ_WINDOW_SQL"
          : sql.includes("?9")
            ? "BRANCH_FTS_SEARCH_SQL"
            : sql.includes("?5")
              ? "BRANCH_FTS_SQL"
              : undefined
      if (tag && !captured.has(tag)) {
        const rows = origQuery.call(this, `EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]
        captured.set(tag, { sql, plan: rows.map((r) => r.detail) })
      }
    }
    return origQuery.call(this, sql)
  } as typeof Database.prototype.query

  const data = openSqlite(":memory:")
  try {
    const cardId = CardId.make("plan-card")
    data.cards.put(stubCard(cardId, "Plan"), stubFacets, { via: "file" })
    const storyId = data.stories.new(cardId)
    const chatId = data.chats.create({ mode: "agent" }, chatTurn(0, null, "hello", "world")).chat.id

    data.evidence(storyId).readHistoryWindow({
      anchorNodeId: NodeId.make(0),
      aroundNodeId: NodeId.make(0),
      before: 2,
      after: 2,
    })
    data.evidence(storyId).searchHistory({ anchorNodeId: NodeId.make(0), query: "UNIQUE_NEEDLE" })
    Effect.runSync(
      data.conversations.read({
        conversation: chatId,
        anchor: NodeId.make(0),
        around: NodeId.make(0),
        before: 2,
        after: 2,
      }),
    )
    Effect.runSync(
      data.conversations.search({
        query: "UNIQUE_NEEDLE",
        scope: { kind: "branch", conversation: chatId, anchor: NodeId.make(0) },
        limit: 10,
      }),
    )
  } finally {
    Object.defineProperty(Database.prototype, "query", origDesc)
    data.close()
  }

  for (const name of ["BRANCH_WINDOW_SQL", "READ_WINDOW_SQL", "BRANCH_FTS_SEARCH_SQL", "BRANCH_FTS_SQL"]) {
    const entry = captured.get(name)
    assert.ok(entry, `expected ${name} to be captured`)
    const orderedBody = extractOrderedCte(entry.sql)
    for (const col of ["nt.text", "nt.note", "nt.prose", "nt.told", "user_text"]) {
      assert.ok(!orderedBody.includes(col), `${name} ordered CTE must not project ${col}:\n${orderedBody}`)
    }
  }

  // Windowed queries must materialize windowed and avoid scanning all nodes in the story/chat
  for (const name of ["BRANCH_WINDOW_SQL", "READ_WINDOW_SQL"]) {
    const plan = captured.get(name)!.plan
    assert.ok(
      plan.some((d) => d.includes("MATERIALIZE windowed")),
      `${name} should materialize windowed:\n${plan.join("\n")}`,
    )
    assert.ok(
      !plan.some((d) => d.includes("SEARCH n USING INDEX sqlite_autoindex_node_1 (story=?)")),
      `${name} must not scan all story nodes in outer join:\n${plan.join("\n")}`,
    )
  }

  // FTS queries must materialize fts_hits
  for (const name of ["BRANCH_FTS_SEARCH_SQL", "BRANCH_FTS_SQL"]) {
    const plan = captured.get(name)!.plan
    assert.ok(
      plan.some((d) => d.includes("MATERIALIZE fts_hits")),
      `${name} should materialize fts_hits:\n${plan.join("\n")}`,
    )
  }
})

test("2,000-turn story and chat branch reads/searches return exact results within deferred-prose latency budget", () => {
  const N = 2_000
  const prosePad =
    "The lantern light flickers across the harbor stones as distant foghorns echo through the mist. ".repeat(35)
  const data = open(":memory:")
  try {
    const cardId = CardId.make("perf-card")
    data.cards.put(stubCard(cardId, "Perf"), stubFacets, { via: "file" })

    const storyId = data.stories.create(cardId)
    const sStore = data.store<Turn>(storyId)
    let sLog = Log.of<Turn>()
    for (let i = 0; i < N; i++) {
      const marker = i === 1_000 ? " UNIQUE_STORY_ANCHOR_NEEDLE " : ""
      const t = storyTurn(i, i === 0 ? null : i - 1, `Action ${i}`, `Turn ${i}:${marker}${prosePad}`)
      const [next, change] = Log.add(sLog, t)
      sLog = next
      sStore.write(change, sLog)
    }

    const c0 = chatTurn(0, null, "User 0", `Reply 0:${prosePad}`)
    const chatId = data.chats.create({ mode: "agent" }, c0).chat.id
    const cStore = data.chatStore(chatId)
    let [cLog] = Log.add(Log.of<ChatTurn>(), c0)
    for (let i = 1; i < N; i++) {
      const marker = i === 1_000 ? " UNIQUE_CHAT_ANCHOR_NEEDLE " : ""
      const t = chatTurn(i, i - 1, `User ${i}`, `Reply ${i}:${marker}${prosePad}`)
      const [next, change] = Log.add(cLog, t)
      cLog = next
      cStore.write(change, cLog, { node: t.id, calls: [] })
    }

    const storyPort = data.evidence(storyId)
    const storyMemory = createMemoryEvidencePort(() => sLog)
    const chatPort = data.conversations
    const anchor = NodeId.make(N - 1)
    const around = NodeId.make(1_000)

    const measureMedian = <T>(fn: () => T): { ms: number; value: T } => {
      let value = fn()
      const times: number[] = []
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now()
        value = fn()
        times.push(performance.now() - t0)
      }
      times.sort((a, b) => a - b)
      return { ms: times[3], value }
    }

    const storyWinAsk = { anchorNodeId: anchor, aroundNodeId: around, before: 2, after: 2 }
    const storyWin = measureMedian(() => storyPort.readHistoryWindow(storyWinAsk))
    assert.deepEqual(storyWin.value, storyMemory.readHistoryWindow(storyWinAsk))
    assert.deepEqual(
      storyWin.value.turns.map((t) => [Number(t.nodeId), t.turn]),
      [
        [998, 999],
        [999, 1000],
        [1000, 1001],
        [1001, 1002],
        [1002, 1003],
      ],
    )
    assert.ok(storyWin.ms < 50, `BRANCH_WINDOW_SQL too slow at 2,000 turns: ${storyWin.ms.toFixed(2)}ms`)

    const chatWin = measureMedian(() =>
      Effect.runSync(chatPort.read({ conversation: chatId, anchor, around, before: 2, after: 2 })),
    )
    assert.ok(chatWin.value)
    assert.deepEqual(
      chatWin.value.turns.map((t) => [Number(t.node), t.turn]),
      [
        [998, 999],
        [999, 1000],
        [1000, 1001],
        [1001, 1002],
        [1002, 1003],
      ],
    )
    assert.ok(chatWin.ms < 50, `READ_WINDOW_SQL too slow at 2,000 turns: ${chatWin.ms.toFixed(2)}ms`)

    const storyFtsAsk = { anchorNodeId: anchor, query: "UNIQUE_STORY_ANCHOR_NEEDLE" }
    const storyFts = measureMedian(() => storyPort.searchHistory(storyFtsAsk))
    assert.deepEqual(storyFts.value, storyMemory.searchHistory(storyFtsAsk))
    assert.deepEqual(
      storyFts.value.hits.map((h) => [Number(h.nodeId), h.turn, h.kind]),
      [[1000, 1001, "reply"]],
    )
    assert.ok(storyFts.ms < 50, `BRANCH_FTS_SEARCH_SQL too slow at 2,000 turns: ${storyFts.ms.toFixed(2)}ms`)

    const chatFts = measureMedian(() =>
      Effect.runSync(
        chatPort.search({
          query: "UNIQUE_CHAT_ANCHOR_NEEDLE",
          scope: { kind: "branch", conversation: chatId, anchor },
          limit: 10,
        }),
      ),
    )
    assert.ok(chatFts.value)
    assert.deepEqual(
      chatFts.value.hits.map((h) => [Number(h.node), h.turn, h.role]),
      [[1000, 1001, "assistant"]],
    )
    assert.ok(chatFts.ms < 50, `BRANCH_FTS_SQL too slow at 2,000 turns: ${chatFts.ms.toFixed(2)}ms`)
  } finally {
    data.close()
  }
})
