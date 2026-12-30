import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
// The step to v35 (#352, sqlite-conversations.ts): the stories of the built-in free-chat card, under whatever id it
// took, become free chats node for node (ids, tree, lines, notes, reasoning with its provider options, titles, stars,
// calls; statuses and siblings mapped, no run made up), their search text the same where a chat keeps it, the card and
// all that hung off it gone, and a player's own card named `_free-chat` untouched with its stories. Foreign keys go
// off around the rebuild alone and are checked whole before it commits; an id once handed out never comes back.
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { chat as chatCard } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { chatTurnOfLegacy, type LegacyNode } from "../src/sqlite-conversations.ts"
import { latest } from "../src/sqlite-schema.ts"
import { withTempDir } from "./helpers.ts"
import { asV43, asV34, seedV34 } from "./v34.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"

const BUILTIN = "_free-chat-1" // the id the built-in card took beside a player's `_free-chat`
const rp = (id: number, parent: number | null, more: Record<string, unknown>) => ({
  id,
  parent,
  theaters: {},
  deliveries: [],
  read: [],
  record: { patches: [], events: [] },
  ...more,
})
const reasoning = { type: "reasoning", text: "想一想", providerOptions: { anthropic: { signature: "sig-0" } } }
const builtinNodes = [
  rp(0, null, {
    input: { text: "你好", note: "轻声地说" },
    reply: [reasoning, { type: "text", text: "你好呀。" }],
    proseStatus: "generated",
  }),
  rp(1, 0, {
    input: { text: "讲个故事吧" },
    reply: [{ type: "text", text: "从前有座山。" }],
    proseStatus: "truncated",
  }),
  rp(2, 0, { input: { text: "讲个故事吧" }, sibling: "swipe", reply: [], proseStatus: "omitted" }),
  rp(3, 1, {
    input: { text: "继续讲" },
    sibling: "edit",
    reply: [{ type: "text", text: "庙里有个老和尚。" }],
    proseStatus: "supplied",
    told: [{ who: "旁白", text: "钟声" }],
  }),
  rp(4, 1, { input: { text: "继续讲" }, sibling: "reword", reply: [], proseStatus: "failed" }),
]
const userNodes = [
  rp(0, null, { reply: [{ type: "text", text: "老和尚在旧角色卡里。" }], proseStatus: "generated" }),
  rp(1, 0, { input: { text: "讲个故事吧" }, reply: [{ type: "text", text: "山。" }], proseStatus: "generated" }),
]
const searches = ['"老和尚"', '"轻声地"', '"讲个故事"', '"从前有"']
const hits = (db: Database) =>
  searches.map((q) =>
    db
      .query(
        "select nt.story, nt.node from node_fts join node_text nt on nt.id = node_fts.rowid where node_fts match ?",
      )
      .values(q)
      .map(([s, n]) => `${String(s)}/${String(n)}`)
      .sort(),
  )
const texts = (db: Database) =>
  db.query("select story, node, text, note, prose, is_turn from node_text order by story, node").all()

/** A v34 library file: a player's card `_free-chat` with a story, the built-in card under `_free-chat-1` with a
 *  branching story that filed calls and recalled a note, its local row and its checkpoint. */
const v34Library = (file: string) => {
  const data = open(file)
  library({ data }).cards.install({ ...chatCard, id: CardId.make("_free-chat"), title: "旧角色卡" }, { via: "file" })
  data.close()
  const db = new Database(file)
  asV34(db)
  const note = hashUtf8("他怕剑。"),
    checkpoint = hashUtf8("{}")
  db.exec(`insert into card (id, title, json, updated, origin) values ('${BUILTIN}', '自由对话',
      '{"id":"${BUILTIN}","title":"自由对话","fiction":[],"greetings":[],"lore":[],"guard":[]}', 1, '{"via":"builtin"}');
    insert into local (card, json) values ('${BUILTIN}', '{"id":"local","name":"${BUILTIN}","card":"${BUILTIN}"}');
    insert into blob (hash, encoding, body, byte_len, created_at) values ('${note}', 'utf8', '他怕剑。', 12, 0),
      ('${checkpoint}', 'utf8', '{}', 2, 0);
    insert into checkpoint (kind, entity_id, hash, origin_edited) values ('card', '${BUILTIN}', '${checkpoint}', 0);`)
  seedV34(db, {
    id: 1,
    card: "_free-chat",
    title: "旧故事",
    head: 1,
    turns: 1,
    last: { text: "讲个故事吧" },
    nodes: userNodes,
  })
  seedV34(db, {
    id: 2,
    card: BUILTIN,
    title: "闲聊",
    starred: true,
    head: 3,
    turns: 3,
    last: { text: "继续讲", invoke: { theater: "x" } },
    nodes: builtinNodes,
  })
  const call = JSON.stringify({
    kind: "call",
    phase: "narrate",
    out: null,
    msgs: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ms: 0,
  })
  db.exec(`insert into call (story, node, json) values (2, 0, '${call}'), (2, 3, '${call}'), (1, 1, '${call}');
    insert into note_ref (story, node, hash) values (2, 0, '${note}');`)
  return { db, note, checkpoint }
}

test("v34 -> v35: the built-in card's stories become free chats node for node; a player's _free-chat card stays", () =>
  withTempDir("tavern-v35-", (dir) => {
    const file = join(dir, "tavern.db")
    const { db, note, checkpoint } = v34Library(file)
    const before = { hits: hits(db), texts: texts(db), calls: db.query("select * from call order by seq").all() }
    const userJson = db.query("select id, parent, json from node where story = 1 order by id").all()
    db.close()

    const data = open(file)
    try {
      // the player's card and its story, as they were
      assert.deepEqual(
        data.stories.list().map((s) => [s.kind, s.id, s.card, s.title]),
        [["story", 1, "_free-chat", "旧故事"]],
      )
      const [only] = data.chats.list()
      assert.deepEqual(only, {
        kind: "chat",
        id: StoryId.make(2),
        incident: null,
        card: null,
        title: "闲聊",
        starred: true,
        settings: {},
        updated: 2,
        turns: 3,
        last: { text: "继续讲" },
        first: { text: "你好", note: "轻声地说" },
      })
      assert.equal(data.stories.get(StoryId.make(2)), undefined) // a chat never opens as a story
      const log = data.chatStore(StoryId.make(2)).read()!
      assert.equal(log.head, 3)
      assert.deepEqual(log.nodes, [
        {
          id: 0,
          parent: null,
          input: { text: "你好", note: "轻声地说" },
          status: "generated",
          steps: [{ parts: [reasoning, { type: "text", text: "你好呀。" }] }],
        },
        {
          id: 1,
          parent: 0,
          input: { text: "讲个故事吧" },
          status: "truncated",
          steps: [{ parts: [{ type: "text", text: "从前有座山。" }] }],
        },
        { id: 2, parent: 0, input: { text: "讲个故事吧" }, status: "generated", sibling: "retry", steps: [] },
        {
          id: 3,
          parent: 1,
          input: { text: "继续讲" },
          status: "supplied",
          sibling: "edit",
          steps: [{ parts: [{ type: "text", text: "庙里有个老和尚。" }] }],
        },
        { id: 4, parent: 1, input: { text: "继续讲" }, status: "failed", sibling: "retry", steps: [] },
      ])
      assert.ok(log.nodes.every(Schema.is(ChatTurn)))
      assert.deepEqual(Object.keys(data.calls(StoryId.make(2)).list()), ["0", "3"])
    } finally {
      data.close()
    }

    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], latest)
      assert.deepEqual(after.query("pragma foreign_key_check").all(), [])
      // the same search finds the same nodes; a chat's node keeps its line, note and prose, and no told line
      assert.deepEqual(hits(after), before.hits)
      assert.deepEqual(texts(after), before.texts)
      assert.deepEqual(after.query("select distinct told from node_text where story = 2").values(), [[""]])
      assert.deepEqual(after.query("select * from call order by seq").all(), before.calls)
      assert.deepEqual(after.query("select id, parent, json from node where story = 1 order by id").all(), userJson)
      // the built-in card is gone with all that hung off it; the player's card stays a file card
      assert.deepEqual(after.query("select id, origin from card").values(), [["_free-chat", '{"via":"file"}']])
      for (const table of ["local", "card_media"])
        assert.deepEqual(after.query(`select * from ${table} where card = ?`).all(BUILTIN), [], table)
      assert.deepEqual(after.query("select * from anchor where kind = 'card' and entity_id = ?").all(BUILTIN), [])
      assert.deepEqual(after.query("select * from note_ref").all(), [])
      assert.deepEqual(after.query("select hash from blob where hash in (?, ?)").all(note, checkpoint), [])
      for (const table of ["tool_ref", "mutation_receipt", "card_draft", "outside"])
        assert.ok(after.query("select name from sqlite_master where type = 'table' and name = ?").get(table), table)
      assert.deepEqual(
        after
          .query("select name from sqlite_master where name in ('mutation_receipt', 'card_draft') order by name")
          .values(),
        [["card_draft"], ["mutation_receipt"]],
      )
    } finally {
      after.close()
    }
  }))

test("v34 -> v35 keeps the id high-water mark: the newest story deleted, and every story deleted", () =>
  withTempDir("tavern-v35-seq-", (dir) => {
    for (const [name, ids, gone, next] of [
      ["newest deleted", [1, 2, 3], [3], 4],
      ["all deleted", [1, 2], [1, 2], 3],
    ] as const) {
      const file = join(dir, `${name}.db`)
      const { db } = v34Library(file)
      db.exec("delete from story")
      for (const id of ids) seedV34(db, { id, card: id === 2 ? BUILTIN : "_free-chat", head: null, nodes: [] })
      db.query("delete from story where id in (select value from json_each(?))").run(JSON.stringify(gone))
      db.close()
      const data = open(file)
      try {
        assert.equal(data.stories.create(CardId.make("_free-chat")), next, name)
        assert.equal(data.chats.create({}, { input: { text: "在吗" }, status: "pending", steps: [] }).chat.id, next + 1)
      } finally {
        data.close()
      }
    }
  }))

test("a library with a broken reference stays at v34, unchanged, and refuses to open", () =>
  withTempDir("tavern-v35-fk-", (dir) => {
    const file = join(dir, "tavern.db")
    const { db } = v34Library(file)
    db.exec("pragma foreign_keys = off; insert into node (story, id, parent, json) values (99, 0, null, '{}')")
    db.close()
    assert.throws(() => open(file), /upgrade to 35 leaves 1 broken references/)
    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], 34)
      assert.equal(after.query("select count(*) from pragma_table_info('story') where name = 'kind'").values()[0][0], 0)
      assert.deepEqual(after.query("select id from card order by id").values(), [["_free-chat"], [BUILTIN]])
    } finally {
      after.close()
    }
  }))

const part = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["text", "reasoning", "image", "tool"]), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    providerOptions: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  }),
])
it.prop(
  "any legacy node becomes a ChatTurn that keeps its tree, its line, and its text and reasoning in order",
  {
    id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
    parent: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))),
    text: Schema.String,
    note: Schema.optionalKey(Schema.String),
    reply: Schema.Array(part),
    status: Schema.NullOr(Schema.Literals(["generated", "omitted", "supplied", "pending", "stopped", "x"])),
    sibling: Schema.NullOr(Schema.Literals(["swipe", "reword", "edit", "y"])),
  },
  ({ id, parent, text, note, reply, status, sibling }) => {
    const legacy: LegacyNode = {
      id,
      parent,
      input: JSON.stringify(note === undefined ? { text } : { text, note }),
      reply: JSON.stringify(reply),
      status,
      sibling,
    }
    const turn = chatTurnOfLegacy(legacy)
    assert.ok(Schema.is(ChatTurn)(turn))
    assert.deepEqual([turn.id, turn.parent, turn.input.text, turn.input.note], [id, parent, text, note || undefined])
    const kept = reply.filter((p) => p.type === "text" || p.type === "reasoning")
    assert.deepEqual(
      turn.steps.flatMap((s) => s.parts).map((p) => [p.type, "text" in p ? p.text : null]),
      kept.map((p) => [p.type, p.text]),
    )
    assert.equal(
      turn.sibling,
      sibling === "edit" ? "edit" : sibling === "swipe" || sibling === "reword" ? "retry" : undefined,
    )
  },
)

test("v36 tool chats become Agent chats, their one instruction Author's and no old scope Author's permission", () =>
  withTempDir("tavern-v37-", (dir) => {
    const file = join(dir, "t.db")
    open(file).close()
    const db = new Database(file)
    const insert = db.query("insert into story(kind, updated, chat, chat_grant) values ('chat', 1, ?, ?)")
    const add = (settings: unknown, grant: string | null = null) => insert.run(JSON.stringify(settings), grant)
    add({ systemPrompt: "plain", scope: "admin", externalMcpIds: ["unused"] })
    add({ systemPrompt: "guide", enabledToolGroups: ["settings"], scope: "readonly", effort: "high" })
    add({ enabledToolGroups: ["docs"], scope: "admin" })
    add({ enabledToolGroups: ["settings"], scope: "admin" })
    add({}, '{"conversationId":4,"nodeId":1}')
    asV43(db)
    db.exec("pragma user_version = 36")
    db.close()
    const data = open(file)
    try {
      assert.deepEqual(
        data.chats
          .list()
          .reverse()
          .map((row) => row.settings),
        [{ systemPrompt: "plain" }, { mode: "agent" }, { mode: "agent" }, { mode: "agent" }, { mode: "agent" }],
      )
      assert.deepEqual(data.agents.list(), {
        "builtin:author": onWorks("builtin:author", { userAdditions: "guide" }),
      })
    } finally {
      data.close()
    }
  }))
