import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { consolidateDream, lookup } from "@effect-tavern/sdk/context"
import { record } from "@effect-tavern/sdk/record"
import { chat } from "../../runtime/test/cards/index.ts"
import { refusal, sandbox } from "./support.ts"

const names = (call: FakeCall) => call.tools?.flatMap((t) => (t.type === "function" ? [t.name] : [])) ?? []
const invoke = (name: string, input: Record<string, unknown>): FakeReply => ({ text: "", toolCalls: [{ name, input }] })
const results = (call: FakeCall) => JSON.stringify(call.prompt.filter((m) => m.role === "tool"))
const scene = { kind: "facts", facts: "The sail tore." } as const
const stateSpec = {
  schema: {
    type: "object",
    properties: { sail: { type: "string" }, secret: { type: "string", "x-hidden": true } },
    required: ["sail", "secret"],
  },
  initial: { sail: "whole", secret: "the captain lied" },
}
const task = { stateSpec, priorState: stateSpec.initial, scene }
const turns = [{ id: 1, prose: "His ship sank." }]
const notes = [{ key: "ship", summary: "ship", text: "The sail tore.", turnRefs: [1] }]
const change = { notes: [{ key: "ship", summary: "wrecked", body: "The ship sank.", turnRefs: [1] }] }
test("lookup has no implicit history, repairs a forbidden selection and discloses only the committed face", async () => {
  let calls = 0
  const out = await lookup({
    card: {
      ...chat,
      lore: [
        { id: "sail", title: "Sail", layers: ["White cloth.", "The hidden emblem."], unlock: { all: [] } },
        { id: "secret", text: "Private chart.", access: { player: true, model: false } },
      ],
    },
    execution: "agent",
    notes,
    input: { text: "Look at the sail." },
    model: fake((o) => {
      assert.ok(names(o).includes("notes_read"))
      assert.ok(!names(o).some((n) => n.startsWith("history_") || n === "code_run"))
      assert.doesNotMatch(JSON.stringify(o.prompt), /Private chart|hidden emblem/)
      if (++calls === 1) return invoke("lore_read", { ids: ["card:sail"] })
      if (calls === 2) {
        assert.match(results(o), /White cloth/)
        return invoke("commit", { deliver: ["card:secret"] })
      }
      assert.match(results(o), /invalid_commit/)
      return invoke("commit", { deliver: ["card:sail"] })
    }),
  })
  assert.equal(calls, 3)
  assert.deepEqual(out.disclosures, [{ id: "sail", layer: 1 }])
})
test("record defaults to a three-step loop, preflights a sparse draft and repairs a rejected commit without a sandbox", async () => {
  let calls = 0
  const out = await record({
    ...task,
    model: fake((o) => {
      assert.deepEqual(names(o), ["commit", "read_output", "state_diff", "state_read", "state_validate"])
      assert.match(JSON.stringify(o.tools?.find((t) => t.name === "commit")), /"sail"/)
      assert.doesNotMatch(JSON.stringify(o.tools?.find((t) => t.name === "state_validate")), /"sail"/)
      assert.doesNotMatch(JSON.stringify(o.prompt), /the captain lied/)
      if (++calls === 1) return invoke("state_validate", { state: { sail: "torn" } })
      if (calls === 2) {
        assert.match(results(o), /\bvalid\b/)
        return invoke("commit", { state: { sail: 123 } })
      }
      assert.match(results(o), /error-text/)
      return invoke("commit", { state: { sail: "torn" } })
    }),
  })
  assert.equal(calls, 3)
  assert.deepEqual(out.patches, [{ op: "replace", path: "/sail", value: "torn" }])
})
test("record skips an empty state and never accepts plain text in place of a tool commit", async () => {
  let calls = 0
  const model = fake(() => {
    calls++
    return { text: JSON.stringify({ state: { sail: "torn" } }) }
  })
  const empty = { schema: { type: "object", properties: {}, additionalProperties: false }, initial: {} }
  assert.deepEqual(await record({ stateSpec: empty, priorState: {}, scene, model }), { patches: [], events: [] })
  assert.equal(calls, 0)
  const failed = await refusal(record({ ...task, model }))
  assert.match(failed.message, /did_not_commit/)
  assert.equal(calls, 3)
})
test("record applies only a sandbox clone's visible changes", async () => {
  const out = await record({
    ...task,
    sandbox,
    model: fake(() =>
      invoke("code_run", {
        code: 'const state = structuredClone(host.state.get()); if ("secret" in state) throw new Error("hidden"); state.sail="torn"; return {kind:"commit",value:{state}}',
      }),
    ),
  })
  assert.deepEqual(out.patches, [{ op: "replace", path: "/sail", value: "torn" }])
})
test("dream repairs an unread rewrite by opening the whole note without a sandbox", async () => {
  let calls = 0
  const out = await consolidateDream({
    execution: "agent",
    turns,
    notes,
    model: fake((o) => {
      assert.deepEqual(names(o), ["commit", "history_read", "history_search", "notes_read", "read_output"])
      if (++calls === 1) return invoke("commit", change)
      if (calls === 2) {
        assert.match(results(o), /invalid_commit/)
        return invoke("notes_read", { keys: ["ship"] })
      }
      assert.match(results(o), /The sail tore/)
      return invoke("commit", change)
    }),
  })
  assert.equal(calls, 3)
  assert.equal(out.ops.length, 1)
})
test("a script that reads a note inside and returns something small earns no rewrite", async () => {
  let calls = 0
  const out = await consolidateDream({
    execution: "agent",
    sandbox,
    turns,
    notes,
    model: fake((o) => {
      if (++calls === 1) return invoke("code_run", { code: 'return (await host.notes.read(["ship"]))[0].body.length' })
      if (calls === 2) return invoke("commit", change)
      if (calls === 3) {
        assert.match(results(o), /invalid_commit/)
        return invoke("notes_read", { keys: ["ship"] })
      }
      return invoke("commit", change)
    }),
  })
  assert.equal(calls, 4)
  assert.equal(out.ops.length, 1)
})
test("neither a truncated native read nor a refused sandbox result authorizes rewriting a note", async () => {
  for (const code of [false, true]) {
    let calls = 0
    const out = await consolidateDream({
      execution: "agent",
      ...(code && { sandbox }),
      turns,
      notes: [{ ...notes[0], text: "a".repeat(16000) }],
      model: fake((o) => {
        if (++calls === 1)
          return code
            ? invoke("code_run", { code: 'await host.notes.read(["ship"]);return "x".repeat(20000)' })
            : invoke("notes_read", { keys: ["ship"] })
        if (calls === 2) {
          assert.match(results(o), code ? /kept whole as blob/ : /truncated/)
          return invoke("commit", change)
        }
        assert.match(results(o), /invalid_commit/)
        return invoke("commit", {})
      }),
    })
    assert.equal(calls, 3)
    assert.deepEqual(out.ops, [])
  }
})
