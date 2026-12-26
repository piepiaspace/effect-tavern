import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Database } from "bun:sqlite"
import { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { Schema } from "effect"
import { open } from "../src/data.ts"
import { latest } from "../src/sqlite-schema.ts"
import { withTempDir } from "./helpers.ts"

test("v46 -> v47 installs the cascaded AgentCore checkpoint table", () =>
  withTempDir("tavern-agent-checkpoint-migration-", (dir) => {
    const file = `${dir}/tavern.db`
    open(file).close()
    const setupDb = new Database(file)
    setupDb.exec("drop table agent_checkpoint; pragma user_version=46")
    setupDb.close()

    const data = open(file)
    const db = new Database(file)
    try {
      assert.equal(db.query("pragma user_version").values()[0][0], latest)
      assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
      assert.ok(db.query("select name from sqlite_master where type='table' and name='agent_checkpoint'").get())
    } finally {
      db.close()
      data.close()
    }
  }))

test("node suspension and checkpoint commit together and claims use generation CAS", () =>
  withTempDir("tavern-agent-checkpoint-write-", (dir) => {
    const data = open(`${dir}/tavern.db`)
    const db = new Database(data.file)
    try {
      const { chat, node } = data.chats.create({}, { input: { text: "continue" }, status: "pending", steps: [] })
      const store = data.chatStore(chat.id)
      const snapshot = Log.of(store.read())
      const suspended = { ...node, status: "suspended" as const }
      assert.ok(Schema.is(ChatTurn)(suspended))
      const [next, change] = Log.replace(snapshot, suspended)
      store.write(change, next, {
        node: NodeId.make(node.id),
        calls: [],
        checkpoint: {
          runId: "run-1",
          generation: 0,
          json: { batchSlots: [{ id: "call-1", status: "awaiting_input" }] },
        },
      })

      assert.equal(store.read()!.nodes[0].status, "suspended")
      assert.deepEqual(store.checkpoints?.(), [
        {
          story: chat.id,
          node: node.id,
          runId: "run-1",
          generation: 0,
          json: { batchSlots: [{ id: "call-1", status: "awaiting_input" }] },
        },
      ])
      assert.equal(data.chats.claimCheckpoint(chat.id, NodeId.make(node.id), "run-1", 4), undefined)
      assert.equal(data.chats.claimCheckpoint(chat.id, NodeId.make(node.id), "run-1", 0)?.generation, 1)
      assert.equal(data.chats.claimCheckpoint(chat.id, NodeId.make(node.id), "run-1", 0), undefined)
      assert.equal(
        (
          db
            .query("select json_extract(json, '$.status') as status from node where story=? and id=?")
            .get(chat.id, node.id) as { status: string } | null
        )?.status,
        "suspended",
      )
      assert.equal(data.chats.del(chat.id), true)
      assert.equal((db.query("select count(*) as n from agent_checkpoint").get() as { n: number } | null)?.n, 0)
    } finally {
      db.close()
      data.close()
    }
  }))
