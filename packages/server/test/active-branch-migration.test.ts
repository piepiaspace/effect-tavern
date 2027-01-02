import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "vite-plus/test"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { openSqlite } from "../src/sqlite.ts"
import { latest, upgrade } from "../src/sqlite-schema.ts"
import { withTempDir } from "./helpers.ts"

const chatTurn = (id: number, parent: number | null, text: string, prose: string): ChatTurn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text },
  status: "generated",
  steps: prose ? [{ parts: [{ type: "text", text: prose }] }] : [],
})

const captureSql = (fn: () => void) => {
  const queries: string[] = []
  const proto = Database.prototype as unknown as { query: (sql: string) => ReturnType<Database["query"]> }
  const origQuery = proto.query
  proto.query = function (this: Database, sql: string) {
    queries.push(sql)
    return origQuery.call(this, sql)
  }
  try {
    fn()
  } finally {
    proto.query = origQuery
  }
  return queries
}

test("v54 -> v55 backfills active_depth and active_turn for all conversations and creates node_text_active", () =>
  withTempDir("tavern-v55-", (dir) => {
    const file = join(dir, "library.db")
    const setup = new Database(file)
    try {
      upgrade(setup, 0)
      // Downgrade node_text to v54 shape (without active_depth, active_turn, or node_text_active)
      setup.exec(`
        drop index if exists node_text_active;
        alter table node_text drop column active_depth;
        alter table node_text drop column active_turn;
        insert into story (id, kind, card, title, head, next, updated, chat, turns)
          values (1, 'chat', null, 'Upgraded Chat', 3, 4, 100, '{}', 2);
        insert into node (story, id, parent, json) values
          (1, 0, null, '{"id":0,"parent":null,"input":{"text":"root"},"status":"generated","steps":[]}'),
          (1, 1, 0, '{"id":1,"parent":0,"input":{"text":"dead sibling"},"status":"generated","steps":[]}'),
          (1, 2, 0, '{"id":2,"parent":0,"input":{"text":""},"status":"generated","steps":[]}'),
          (1, 3, 2, '{"id":3,"parent":2,"input":{"text":"active leaf"},"status":"generated","steps":[]}');
        insert into node_text (story, node, text, note, prose, told, is_turn) values
          (1, 0, 'root lantern', '', 'reply0', '', 1),
          (1, 1, 'dead sibling lantern', '', 'reply1', '', 1),
          (1, 2, '', '', 'non-turn continuation', '', 0),
          (1, 3, 'active leaf lantern', '', 'reply3', '', 1);
        pragma user_version = 54;
      `)
    } finally {
      setup.close()
    }

    const data = openSqlite(file)
    try {
      const check = new Database(file, { readonly: true })
      try {
        assert.equal(check.query("pragma user_version").values()[0][0], latest)
        assert.deepEqual(
          check.query("select node, active_depth, active_turn from node_text where story = 1 order by node").values(),
          [
            [0, 0, 1],
            [1, null, null],
            [2, 1, 1],
            [3, 2, 2],
          ],
        )
        const indexes = check.query("pragma index_list('node_text')").all() as { name: string }[]
        assert.ok(indexes.some((idx) => idx.name === "node_text_active"))
      } finally {
        check.close()
      }

      const found = Effect.runSync(
        data.conversations.search({ query: "lantern", scope: { kind: "workspace" }, limit: 8 }),
      )
      assert.deepEqual(
        found?.hits.map((h) => ({ node: h.node, turn: h.turn })),
        [
          { node: 3, turn: 2 },
          { node: 0, turn: 1 },
        ],
      )
    } finally {
      data.close()
    }
  }))

test("O(1) appends, branch switches, drops, and zero FTS updates on active-branch transitions", () =>
  withTempDir("tavern-active-branch-", (dir) => {
    const file = join(dir, "library.db")
    const data = openSqlite(file)
    try {
      const t0 = chatTurn(0, null, "root lantern", "root reply")
      const { chat } = data.chats.create({ mode: "agent" }, t0)
      const h = Log.hold(data.chatStore(chat.id))

      // Normal append to head: O(1), touches only the new node_text row (no UPDATE on earlier rows)
      const appendSql = captureSql(() => {
        h.commit(Log.add(h.log, chatTurn(1, 0, "branch A lantern", "reply A")), { node: NodeId.make(1), calls: [] })
      })
      assert.ok(appendSql.some((q) => /insert into node_text/i.test(q)))
      assert.ok(!appendSql.some((q) => /update node_text/i.test(q)), "O(1) append must not update earlier rows")

      // Add sibling branch B under root 0: switches active branch from [0,1] to [0,2]
      h.commit(Log.add(h.log, chatTurn(2, 0, "branch B lantern", "reply B")), { node: NodeId.make(2), calls: [] })
      h.commit(Log.add(h.log, chatTurn(3, 2, "branch B2 lantern", "reply B2")), { node: NodeId.make(3), calls: [] })

      const readActive = () => {
        const raw = new Database(file, { readonly: true })
        try {
          return raw
            .query("select node, active_depth, active_turn from node_text where story = ? order by node")
            .values(chat.id)
        } finally {
          raw.close()
        }
      }

      assert.deepEqual(readActive(), [
        [0, 0, 1],
        [1, null, null],
        [2, 1, 2],
        [3, 2, 3],
      ])

      // Checkout back to branch A (node 1): updates only active_depth/active_turn, never inserts into node_fts
      const checkoutSql = captureSql(() => {
        h.commit(Log.checkout(h.log, NodeId.make(1)))
      })
      assert.ok(checkoutSql.some((q) => /update node_text set active_depth/i.test(q)))
      assert.ok(!checkoutSql.some((q) => /insert into node_text/i.test(q)))
      assert.deepEqual(readActive(), [
        [0, 0, 1],
        [1, 1, 2],
        [2, null, null],
        [3, null, null],
      ])

      // Drop active branch A (node 1): head falls back to newest surviving leaf (node 3)
      h.commit(Log.drop(h.log, NodeId.make(1)))
      assert.deepEqual(readActive(), [
        [0, 0, 1],
        [2, 1, 2],
        [3, 2, 3],
      ])

      const hits = Effect.runSync(
        data.conversations.search({ query: "lantern", scope: { kind: "workspace" }, limit: 8 }),
      )
      assert.deepEqual(
        hits?.hits.map((hit) => ({ node: hit.node, turn: hit.turn })),
        [
          { node: 3, turn: 3 },
          { node: 2, turn: 2 },
          { node: 0, turn: 1 },
        ],
      )

      // Verify FTS5 integrity after all branch switches and drops
      const raw = new Database(file)
      try {
        raw.exec("insert into node_fts(node_fts, rank) values('integrity-check', 1)")
      } finally {
        raw.close()
      }
    } finally {
      data.close()
    }
  }))
