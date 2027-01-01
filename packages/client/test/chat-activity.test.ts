import assert from "node:assert/strict"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import type { ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { chatOps, chatToolNames } from "@effect-tavern/runtime/src/chat-tools.ts"
import { test } from "vite-plus/test"
import { settledMs } from "../src/run-clock.ts"
import {
  chatIndex,
  describe,
  digest,
  errorKey,
  groupTraceParts,
  now,
  opVerb,
  retiredDrafts,
  type Names,
} from "../src/chat-activity.ts"
import { supersededDrafts } from "../src/chat-index.ts"

const table: Record<string, string> = {
  "card:ferry": "渡口",
  "card:card-607d494c": "舒恩",
  "pack:pack-1": "默认写作包",
  "setting:pack-1": "默认写作包",
  "draft:d-lamp": "灯铺",
  "receipt:r-pack": "默认写作包",
}
const names: Names = (kind, id) => table[`${kind}:${id}`]
const inline = (value: unknown) => ({ storage: "inline", value }) as never
const blob = () =>
  ({ storage: "blob", hash: "0".repeat(64), head: "", tail: "", totalLines: 100, byteLength: 9999 }) as never
const call = (name: string, input: unknown, output?: unknown, status = "completed", extra?: Record<string, unknown>) =>
  ({
    toolCallId: name,
    name,
    input,
    status,
    ...(output !== undefined && { output: inline(output) }),
    ...extra,
  }) as never

test("draft and receipt index follows changes across turns, including chained draft edits and blobs", () => {
  const firstDraft = call(
    "cards_draft",
    { edit: { card: "card-607d494c", revision: "rev", set: [] }, summary: "补全人设" },
    { draft: { id: "d-1", card: "card-607d494c", title: "舒恩" } },
    "completed",
    { draftId: "d-1" },
  )
  // A second edit on the first draft whose output went to a blob still inherits the title/card and retires d-1.
  const secondDraft = {
    toolCallId: "d2",
    name: "cards_draft",
    input: { edit: { draft: "d-1", set: [] }, summary: "再改一遍" },
    status: "completed",
    output: blob(),
    draftId: "d-2",
  } as unknown as ChatLiveToolCall
  const drop = call("cards_discard", { draft: "d-2" }, { withdrawn: "d-2" })
  const applied = call(
    "config_apply",
    { target: { kind: "pack", id: "pack-1" }, changes: [] },
    { receipt: { id: "r-1", targetKind: "pack", targetId: "pack-1" } },
    "completed",
    { receiptId: "r-1" },
  )
  const turn = (...calls: ChatLiveToolCall[]) => ({
    steps: [{ parts: calls.map((call) => ({ type: "tool-call" as const, call })) }],
  })
  const failed = call("cards_draft", { edit: { draft: "d-2" } }, { ok: false })
  const idx = chatIndex([turn(firstDraft, secondDraft, failed, applied), turn(drop)])
  assert.deepEqual(
    [...idx.retired],
    [
      ["d-1", "replaced"],
      ["d-2", "withdrawn"],
    ],
  )
  assert.deepEqual(idx.drafts.get("d-1"), { title: "舒恩", card: "card-607d494c" })
  assert.deepEqual(idx.drafts.get("d-2"), { title: "舒恩", card: "card-607d494c" })
  assert.deepEqual(idx.receipts.get("r-1"), { kind: "pack", id: "pack-1" })
  assert.deepEqual([...retiredDrafts([turn(firstDraft, secondDraft)])], [["d-1", "replaced"]])
})

test("a run of work shows the draft it ended on: the ones it revised on the way are steps", () => {
  const made = (id: string, edit?: object, output: object = { draft: { id } }) =>
    call("cards_draft", { ...(edit && { edit }), summary: id }, output, "completed", { draftId: id })
  const first = made("d-1", { card: "ferry" })
  const second = made("d-2", { draft: "d-1" }, { draft: { id: "d-2" }, replaced: "d-1" })
  const refused = call("cards_draft", { edit: { draft: "d-2" } }, { ok: false, errors: 1 })
  const third = made("d-3", { draft: "d-2" })
  const other = made("d-9")
  assert.deepEqual([...supersededDrafts([first, second, refused, third, other])], ["d-1", "d-2"])
  assert.deepEqual([...supersededDrafts([first, refused, other])], [], "a refused revision replaces nothing")
  // what an earlier turn left is not this run's to fold: its card stays and says a newer one is there
  assert.deepEqual([...supersededDrafts([first])], [])
})

test("cards and drafts resolve to semantic titles and never leak opaque draft or receipt ids", () => {
  // cards_draft resolves shelf card id through names even if draft.title is absent
  assert.equal(
    describe(call("cards_draft", { edit: { card: "card-607d494c" } }, { draft: { card: "card-607d494c" } }), names)
      .object,
    "舒恩",
  )
  // cards_draft editing a draft resolves via names("draft", ...), and omits unknown opaque draft ids
  assert.equal(
    describe(call("cards_draft", { edit: { draft: "d-lamp" } }, { ok: false, errors: 1 }), names).object,
    "灯铺",
  )
  assert.equal(
    describe(call("cards_draft", { edit: { draft: "d-4e172f016d09" } }, { ok: false, errors: 1 }), names).object,
    undefined,
  )
  // cards_discard resolves known drafts and omits unknown opaque draft ids
  assert.equal(describe(call("cards_discard", { draft: "d-lamp" }), names).object, "灯铺")
  assert.equal(describe(call("cards_discard", { draft: "d-4e172f016d09" }), names).object, undefined)
  // cards_read and prompt_preview support draft inputs
  assert.equal(describe(call("cards_read", { draft: "d-lamp" }), names).object, "灯铺")
  assert.equal(describe(call("prompt_preview", { draft: "d-lamp" }, { messages: [{}] }), names).object, "灯铺")
  // cards_list is recognized as its own verb with card count
  assert.deepEqual(describe(call("cards_list", {}, { cards: [{ id: "ferry" }, { id: "card-607d494c" }] }), names), {
    orb: "searching",
    verb: "trace.cardsList",
    result: { key: "trace.cards", params: { n: 2 } },
  })
  // receipts_undo resolves target via receipt index when output is absent (running/failed) and never leaks r-...
  assert.equal(describe(call("receipts_undo", { id: "r-pack" }, undefined, "failed"), names).object, "默认写作包")
  assert.equal(describe(call("receipts_undo", { id: "r-452340a008bc" }, undefined, "failed"), names).object, undefined)
})

test("a call names what it touches by the library's name, and what came of it", () => {
  assert.deepEqual(describe(call("cards_read", { card: "ferry" }), names), {
    orb: "searching",
    verb: "trace.cardsRead",
    object: "渡口",
  })
  // config_read resolves setting ids via names("setting", id) into chips even before output arrives
  assert.deepEqual(describe(call("config_read", { ids: ["pack-1"] }, undefined, "running"), names).items, [
    "默认写作包",
  ])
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
  assert.deepEqual([read.kinds, read.items, read.itemsMore], [["settings.agents"], undefined, 2])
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

test("every tool the assistant is given is said in words, never by its wire name", () => {
  const ops = chatOps({ ops: catalog, ports: {} }, { mode: "agent" }, { frozenEvidence: {} } as never)
  for (const name of chatToolNames(ops)) {
    assert.notEqual(describe(call(name, {}), names).verb, "trace.tool", name)
    if (name !== "read_output") assert.notEqual(digest([call(name, {})], names).done[0].key, "digest.tool", name)
  }
  // a script reaches what the assistant does and the compilers beside it
  for (const { name, effects } of opsFor(catalog, { surface: "codemode" }))
    if (!effects.spendsModel) assert.ok(opVerb(name), name)
})

test("a search of past chats says what was looked for and how much came back, a reading the chat's own name", () => {
  const found = describe(call("conversation_search", { query: "灯塔" }, { hits: [{}, {}] }), names)
  assert.deepEqual([found.object, found.result], ["灯塔", { key: "trace.hits", params: { n: 2 } }])
  assert.equal(describe(call("conversation_read", { conversation: 3 }, { title: "结局" }), names).object, "结局")
})

test("a script and catalog_inspect summarize ops as localized verb keys, capped at one", () => {
  const ran = describe(
    call(
      "code_run",
      { script: "…" },
      {
        calls: [
          { name: "world.act" },
          { name: "world.act" },
          { name: "world.patch" },
          { name: "world.holds" },
          { name: "docs.search", status: "error" },
          { name: "cards.read" },
        ],
      },
    ),
    names,
  )
  assert.deepEqual(ran.kinds, ["trace.worldAct"])
  assert.equal(ran.kindsMore, 4)
  assert.deepEqual(ran.result, { key: "trace.failedCalls", params: { n: 1 } })

  const inspected = describe(
    call("catalog_inspect", { names: ["world.act", "world.story", "prompt.narrate", "Card"] }),
    names,
  )
  assert.deepEqual(inspected.kinds, ["trace.worldAct"])
  assert.equal(inspected.kindsMore, 3)
})

test("groupTraceParts folds consecutive batchable calls without touching single or non-batchable calls", () => {
  const part = (c: never) => ({ type: "tool-call" as const, call: c })
  const think = { type: "reasoning" as const, text: "hmm" }
  const grouped = groupTraceParts([
    part(call("docs_read", { id: "a" })),
    part(call("docs_read", { id: "b" })),
    part(call("docs_read", { id: "c" })),
    think,
    part(call("read_output", { hash: "1" })),
    part(call("read_output", { hash: "2" })),
    part(call("cards_draft", { card: { id: "x" } })),
    part(call("cards_draft", { card: { id: "y" } })),
  ])
  assert.equal(grouped.length, 5)
  assert.equal(grouped[0].type, "batch")
  if (grouped[0].type === "batch") assert.equal(grouped[0].calls.length, 3)
  assert.equal(grouped[1].type, "reasoning")
  assert.equal(grouped[2].type, "batch")
  if (grouped[2].type === "batch") assert.equal(grouped[2].calls.length, 2)
  assert.equal(grouped[3].type, "tool-call")
  assert.equal(grouped[4].type, "tool-call")
})

test("a run's work is said once a kind, in its order, three at most, and only what went through", () => {
  const said = (...calls: unknown[]) =>
    digest(calls as never, (kind, id) => (kind === "external" && id === "mcp__s__paint" ? "Studio · Paint" : undefined))
  const apply = (kind: string) => call("config_apply", { target: { kind, id: "x" } })
  assert.deepEqual(
    said(
      call("docs_search", {}),
      call("docs_read", {}),
      call("read_output", {}),
      call("cards_draft", {}, {}, "failed"),
    ),
    { done: [{ key: "digest.docs" }], more: 0 },
  )
  assert.deepEqual(said(apply("persona"), apply("persona"), apply("pack")).done, [
    { key: "digest.changedPersona" },
    { key: "digest.changedPack" },
  ])
  const long = said(call("docs_list", {}), call("config_read", {}), call("world_act", {}), call("code_run", {}))
  assert.deepEqual([long.done.length, long.more], [3, 1])
  assert.deepEqual(said(call("someone_elses", {})).done, [{ key: "digest.tool", params: { name: "someone_elses" } }])
  assert.deepEqual(said(call("mcp__s__paint", {})).done, [{ key: "digest.tool", params: { name: "Studio · Paint" } }])
  assert.deepEqual(said(), { done: [], more: 0 })
})

test("a run's clock starts from the work already on record, never the wait for the player", () => {
  const ran = (ms?: number, waitMs?: number) => ({
    type: "tool-call",
    call: { ...(ms && { ms }), ...(waitMs && { waitMs }) },
  })
  const thought = (ms: number) => ({ type: "reasoning", text: "", ms })
  const turn = (stats: object | undefined, ...steps: unknown[][]) =>
    settledMs({ ...(stats && { stats }), steps: steps.map((parts) => ({ parts })) } as never)
  assert.equal(turn(undefined), 0)
  assert.equal(turn(undefined, [thought(300), ran(50, 9000)]), 350)
  // a request that has ended carries its own thinking; the one under way does not yet
  assert.equal(turn({ steps: 1, ms: 1000 }, [thought(300), ran(50)], [thought(200)]), 1250)
})

test("structured tool error codes map to short localized phrases", () => {
  assert.equal(errorKey("conflict"), "chat.call.conflict")
  assert.equal(errorKey("rejected"), "chat.call.rejected")
  assert.equal(errorKey("sandbox-fault"), "chat.call.scriptFailed")
  assert.equal(errorKey("timeout"), "chat.call.timeout")
  assert.equal(errorKey("unavailable"), "chat.call.unavailable")
  assert.equal(errorKey("not_found"), "chat.call.notFound")
  assert.equal(errorKey("anything_else"), "chat.call.failed")
  assert.equal(errorKey(undefined), "chat.call.failed")
})

test("input the model left out or wrote wrong still reads as a line", () => {
  for (const input of [null, "text", [], { card: 3, target: "x", ids: "routing", names: [1] }])
    for (const name of [
      "cards_list",
      "cards_read",
      "cards_draft",
      "cards_discard",
      "config_apply",
      "config_read",
      "catalog_inspect",
      "code_run",
      "mcp_unknown",
    ])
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
