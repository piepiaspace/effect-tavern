// What goes wrong on a wire, over real wires: a reply cut at its output cap in the middle of its calls, a relay that
// takes no cache_control, a stream that drops after its first chunk. The turn mends itself or is filed as failed, and
// the conversation goes on either way.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Effect, Schema } from "effect"
import { breakpoints } from "./wire-contract.ts"
import type { Library } from "../src/library.ts"
import { chatOf, pair, PAIRS, say, withLab } from "./wire-lab.ts"

const FORMATS = Object.keys(PAIRS) as Format[]
const stamping = () => {
  const run: string[] = []
  const op = defineOp({
    name: "cards.stamp",
    title: "Stamp",
    description: "Stamp a card.",
    input: Schema.Struct({ mark: Schema.String }),
    output: Schema.Struct({ stamped: Schema.String }),
    effects: { mutatesAsset: true },
    tier: "direct",
    run: ({ mark }) => Effect.sync(() => (run.push(mark), { stamped: mark })),
  })
  return { run, ops: [op as AnyOp] }
}
const stamp = (id: string, mark: string) => ({ toolCalls: [{ id, name: "cards_stamp", arguments: { mark } }] })
const agent = (format: Format) => ({ mode: "agent", model: pair(format) })
/** Author thinks hard and writes without asking. */
const unattended = (lib: Library) => lib.agents.set("builtin:author", { permission: "admin", effort: "high" })

for (const format of FORMATS)
  test(`${format}: calls cut at the output cap never run, and the model asks again in fewer words`, () =>
    withLab("length", async (lab) => {
      const { run, ops } = stamping()
      const { model } = PAIRS[format]
      lab.mock.on(
        { model, sequenceIndex: 0 },
        { ...stamp("slot_long", "长长的印文".repeat(40)), finishReason: "length" },
      )
      lab.mock.on({ model, sequenceIndex: 1 }, stamp("slot_short", "短印"))
      lab.mock.on({ model, sequenceIndex: 2 }, { content: "盖好了。" })
      let chat = 0
      await lab.boot(ops, async (base, lib) => {
        unattended(lib)
        const s = await say(`${base}/chats`, { input: { text: "盖印" }, settings: agent(format) })
        chat = (await s.until("created")).conversation
        await s.rest()
        const [node] = (await chatOf(base, chat)).nodes
        assert.equal(node.status, "generated", JSON.stringify(node.fault))
      })
      assert.deepEqual(run, ["短印"])
      const sent = lab.turns()
      assert.equal(sent.length, 3)
      assert.match(JSON.stringify(sent[1].body), /arguments_truncated/)
      const node = await lab.inspect("t.db", "turn", "0", "--chat", String(chat), "--full")
      assert.deepEqual(
        node.steps.filter((s: { kind: string }) => s.kind === "tool").map((s: any) => s.status),
        ["failed", "completed"],
      )
    }))

const refusal = (message: string) => ({ error: { type: "invalid_request_error", message }, status: 400 })

test("a relay that refuses cache_control is asked once more without it, and not with it again in that turn", () =>
  withLab("cache", async (lab) => {
    const { run, ops } = stamping()
    const { model } = PAIRS.anthropic
    lab.mock.on(
      { model, predicate: (_req, sent) => !!sent?.raw.includes('"cache_control"') },
      refusal("Extra inputs are not permitted"),
    )
    lab.mock.on({ model, toolCallId: "slot" }, { content: "盖好了。" })
    lab.mock.on({ model }, stamp("slot", "印"))
    await lab.boot(ops, async (base, lib) => {
      unattended(lib)
      const s = await say(`${base}/chats`, { input: { text: "盖印" }, settings: agent("anthropic") })
      const chat = (await s.until("created")).conversation
      await s.rest()
      const [node] = (await chatOf(base, chat)).nodes
      assert.equal(node.status, "generated", JSON.stringify(node.fault))
    })
    assert.deepEqual(run, ["印"])
    assert.deepEqual(
      lab.turns().map((r) => [r.status, breakpoints(r.body) > 0]),
      [
        [400, true],
        [200, false],
        [200, false],
      ],
    )
  }))

test("a request refused for something else is filed as the upstream said it, and the next one keeps its cache", () =>
  withLab("refused", async (lab) => {
    const { model } = PAIRS.anthropic
    lab.mock.on({ model, predicate: (_req, sent) => !!sent?.raw.includes("短的") }, { content: "好。" })
    lab.mock.on({ model }, refusal("prompt is too long: 1000001 tokens"))
    await lab.boot([], async (base, lib) => {
      unattended(lib)
      const s = await say(`${base}/chats`, { input: { text: "太长" }, settings: agent("anthropic") })
      const chat = (await s.until("created")).conversation
      await s.rest()
      await (await say(`${base}/chats/${chat}/commands`, { kind: "send", input: { text: "短的" } })).rest()
      const [refused, next] = (await chatOf(base, chat)).nodes
      assert.deepEqual([refused.status, refused.fault?.reason, next.status], ["failed", "invalid-request", "generated"])
      assert.match(refused.fault?.body ?? "", /prompt is too long/)
    })
    assert.ok(breakpoints(lab.turns().at(-1)!.body) > 0)
  }))

for (const format of FORMATS)
  test(`${format}: a stream that drops leaves the turn failed and the conversation free`, () =>
    withLab("drop", async (lab) => {
      const { model } = PAIRS[format]
      lab.mock.on({ model, sequenceIndex: 0 }, { content: "灯塔的光扫过来，又扫过去。" }, { truncateAfterChunks: 1 })
      lab.mock.on({ model }, { content: "这回说完了。" })
      let chat = 0
      await lab.boot([], async (base, lib) => {
        unattended(lib)
        const s = await say(`${base}/chats`, { input: { text: "说" }, settings: agent(format) })
        chat = (await s.until("created")).conversation
        await s.rest()
        const [cut] = (await chatOf(base, chat)).nodes
        assert.equal(cut.status, "failed", JSON.stringify(cut))
        assert.ok(cut.fault)
        await (await say(`${base}/chats/${chat}/commands`, { kind: "send", input: { text: "再说" } })).rest()
        assert.equal((await chatOf(base, chat)).nodes[1].status, "generated")
      })
      const node = await lab.inspect("t.db", "turn", "0", "--chat", String(chat), "--full")
      assert.equal(node.status, "failed")
    }))
