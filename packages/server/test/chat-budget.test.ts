import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import { fake } from "@effect-tavern/provider"
import { defineOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { batch, type Step } from "../src/sqlite-batch.ts"
import { chatStore } from "../src/sqlite-chats.ts"
import { call, turns } from "./chat-driver.ts"
import { withTempDir } from "./helpers.ts"

test("a run past two dozen steps ends on the model's own answer; its requests on one chat node retain one copy of long text and a bounded number of /__db crossings", () =>
  withTempDir("chat-budget-", async (dir) => {
    const data = open(dir + "/library.db")
    const db = new Database(data.file)
    let crossings = 0
    let sent = 0
    // The WebView crosses once per batch, once for each standalone query.
    const bridge = {
      batch(steps: Step[]) {
        crossings++
        sent += Buffer.byteLength(JSON.stringify(steps))
        return batch(db, steps)
      },
      query(sql: string) {
        crossings++
        return db.query(sql)
      },
    } as unknown as Database
    const text = "x".repeat(18 * 1024)
    const op = defineOp({
      name: "docs.page",
      title: "Read",
      description: "Read a large page.",
      effects: {},
      tier: "direct",
      input: Schema.Struct({ n: Schema.Int }),
      output: Schema.String,
      run: () => Effect.succeed(text),
    })
    let n = 0
    const model = fake(turns(() => (++n > 24 ? { text: "done" } : call("docs_page", { n }, "call" + n))))
    const lib = library({ data: { ...data, ...chatStore(bridge, () => false) }, chatOps: [op], model: () => model })
    try {
      await Effect.runPromise(
        Stream.runDrain(lib.chats.open({ input: { text: "a".repeat(1024) }, settings: { mode: "agent" } })),
      )
      const runs = crossings
      const [row] = data.chats.list()
      const node = data.chatStore(row.id).read()!.nodes[0]
      assert.deepEqual([node.status, node.truncation, node.stats?.steps], ["generated", undefined, 25])
      const calls = data.chatCalls(row.id).get(NodeId.make(0))
      assert.equal(calls.length, 25)
      assert.equal(calls.at(-1)?.msgs.length, 50)
      const sizes = db
        .query(`select (select sum(byte_len) from blob) + (select sum(length(cast(json as blob))) from call) +
        (select sum(length(cast(json as blob))) from node) as size, (select count(*) from blob where body=?) as copies`)
        .get(text) as { size: number; copies: number }
      assert.equal(sizes.copies, 1)
      assert.ok(sizes.size < 256 * 1024, `${sizes.size} stored bytes`)
      // Durable AgentCore boundaries write the growing turn after each batch. Bound bridge traffic for this 25-step run.
      assert.ok(sent < 1536 * 1024, `${sent} bytes over the bridge`)
      assert.ok(runs <= 2 + 2 * calls.length, `${runs} crossings`)
    } finally {
      db.close()
      data.close()
    }
  }))
