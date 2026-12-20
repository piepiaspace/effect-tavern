import assert from "node:assert/strict"
import type { ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { test } from "vite-plus/test"
import { describe, now, retiredDrafts, type Names } from "../src/chat-activity.ts"

const table: Record<string, string> = { "card:ferry": "渡口", "pack:pack-1": "默认写作包" }
const names: Names = (kind, id) => table[`${kind}:${id}`]
const inline = (value: unknown) => ({ storage: "inline", value }) as never
const call = (name: string, input: unknown, output?: unknown, status = "completed") =>
  ({ toolCallId: name, name, input, status, ...(output !== undefined && { output: inline(output) }) }) as never

test("draft history follows successful changes across turns on the chosen branch", () => {
  const edit = call(
    "cards_draft",
    { edit: { draft: "old" } },
    { draft: { title: "灯铺", card: "lamp" }, replaced: "old" },
  )
  assert.equal(describe(edit, names).object, "灯铺")
  const drop = call("cards_discard", { draft: "new" }, { withdrawn: "new" })
  assert.equal(describe(drop, names).verb, "trace.cardsDiscard")
  const turn = (...calls: ChatLiveToolCall[]) => ({
    steps: [{ parts: calls.map((call) => ({ type: "tool-call" as const, call })) }],
  })
  const first = turn(edit, call("cards_draft", { edit: { draft: "new" } }, { ok: false }))
  assert.deepEqual(
    [...retiredDrafts([first, turn(drop)])],
    [
      ["old", "replaced"],
      ["new", "withdrawn"],
    ],
  )
  assert.deepEqual([...retiredDrafts([first])], [["old", "replaced"]])
})

test("a call names what it touches by the library's name, and what came of it", () => {
  assert.deepEqual(describe(call("cards_read", { card: "ferry" }), names), {
    orb: "searching",
    verb: "trace.cardsRead",
    object: "渡口",
  })
  const read = describe(
    call(
      "config_read",
      { ids: ["routing", "pack-1", "hat-9"] },
      {
        targets: [
          { kind: "routing", id: "routing" },
          { kind: "pack", id: "pack-1" },
          { kind: "hat", id: "hat-9", name: "旧帽" },
        ],
      },
    ),
    names,
  )
  assert.deepEqual([read.object, read.kinds], ["默认写作包 · 旧帽", ["settings.routing"]])
  const applied = describe(
    call("config_apply", { target: { kind: "pack", id: "pack-1" }, changes: [{ path: "/a", from: 1, to: 2 }] }),
    names,
  )
  assert.equal(applied.object, "默认写作包")
  assert.deepEqual(applied.result, { key: "trace.changes", params: { n: 1 } })
  assert.equal(describe(call("config_apply", { target: { kind: "pack", id: "gone" } }), names).object, "gone")
})

test("a finding against the model is amiss, a clean one is not", () => {
  const card = { id: "t", title: "简版门" }
  const bad = describe(call("cards_validate", { card }, { ok: false, errors: 1, warnings: 0 }), names)
  assert.deepEqual([bad.object, bad.result, bad.amiss], ["简版门", { key: "trace.errors", params: { n: 1 } }, true])
  const good = describe(call("cards_validate", { card }, { ok: true, errors: 0, warnings: 0 }), names)
  assert.deepEqual([good.result, good.amiss], [{ key: "trace.passed" }, undefined])
})

test("a script is said by the operations it called", () => {
  const ran = describe(
    call(
      "code_run",
      { script: "…" },
      { calls: [{ name: "world.act" }, { name: "world.act" }, { name: "docs.search", status: "error" }] },
    ),
    names,
  )
  assert.equal(ran.object, "world.act · docs.search")
  assert.deepEqual(ran.result, { key: "trace.failedCalls", params: { n: 1 } })
})

test("input the model left out or wrote wrong still reads as a line", () => {
  for (const input of [null, "text", [], { card: 3, target: "x", ids: "routing", names: [1] }])
    for (const name of ["cards_read", "config_apply", "config_read", "catalog_inspect", "code_run", "mcp_unknown"])
      assert.ok(describe(call(name, input), names).verb)
  assert.equal(describe(call("mcp_unknown", {}), names).object, "mcp_unknown")
})

test("the run's line follows the work: asked, thinking, writing, running, held, then reading the results", () => {
  const none = new Set<string>()
  const part = (c: never) => ({ type: "tool-call", call: c }) as never
  const think = { type: "reasoning", text: "…" } as never
  assert.equal(now([], names, none).at, "asking")
  assert.equal(now([think], names, none).at, "thinking")
  assert.equal(now([part(call("code_run", null, undefined, "input"))], names, none).at, "writing")
  const two = [
    part(call("docs_read", { id: "a" }, undefined, "running")),
    part(call("cards_read", { card: "ferry" }, undefined, "called")),
  ]
  assert.deepEqual(now(two, names, none), {
    at: "running",
    line: { orb: "searching", verb: "trace.docsRead", object: "a" },
    more: 1,
  })
  assert.equal(now(two, names, new Set(["cards_read"])).at, "gated")
  const done = [think, part(call("docs_list", {}, { pages: [] })), part(call("cards_read", { card: "ferry" }, {}))]
  const after = now(done, names, none)
  assert.deepEqual(
    [after.at, "line" in after && after.line.object, "more" in after && after.more],
    ["digesting", "渡口", 1],
  )
})
