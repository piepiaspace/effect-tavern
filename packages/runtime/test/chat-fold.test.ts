// The pure half of free chat (#352): the one fold a live reader and the persisted node both read, the steps a node keeps
// once a run settles, a tool's output kept bounded, read back the same way every time and paged back whole, and the Run
// settings in their one stored shape.
import { it } from "@effect/vitest"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { toolResultOutput } from "@effect-tavern/provider/src/tool-result.ts"
import {
  applyChatSettingsPatch,
  ChatSettingsPatch,
  EXCERPT_HEAD_CHARS,
  EXCERPT_TAIL_CHARS,
  INLINE_TOOL_RESULT_BYTES,
  normalizeChatSettingsPatch,
  type ChatSettings,
} from "../src/chat.ts"
import { chatRunStart, foldChatRun, resultOfFact, settleSteps, trimToolOutput } from "../src/chat-fold.ts"
import { pageOf } from "../src/chat-tools.ts"
import {
  ChatAnswer,
  ChatFailure,
  ChatOpen,
  chatCommandAt,
  ChatStop,
  ChatStopped,
  decodeChatCommand,
  decodeChatFrame,
  runs,
  type ChatLiveStep,
  type ChatStreamEvent,
} from "../src/chat-protocol.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import { Rejected } from "../src/rejected.ts"
import { hashUtf8, type ObjectId } from "../src/storage.ts"

const sink = () => {
  const kept = new Map<ObjectId, string>()
  return { kept, put: (hash: ObjectId, text: string) => void kept.set(hash, text) }
}
const bytes = (s: string) => new Blob([s]).size

it.prop(
  "a tool's output is inline up to the threshold, else whole by hash with a head and tail that are its own ends",
  { text: Schema.String, repeat: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3000 })) },
  ({ text, repeat }) => {
    const value = (text || "x").repeat(repeat)
    const s = sink()
    const out = trimToolOutput(value, s)
    const whole = value.replace(/\p{Surrogate}/gu, "\uFFFD")
    if (bytes(whole) <= INLINE_TOOL_RESULT_BYTES) {
      assert.deepEqual([out, s.kept.size], [{ storage: "inline", value }, 0])
      return
    }
    assert.ok(out.storage === "blob")
    assert.deepEqual([out.hash, s.kept.get(out.hash), out.byteLength], [hashUtf8(whole), whole, bytes(whole)])
    assert.ok(whole.startsWith(out.head) && whole.endsWith(out.tail))
    assert.ok(out.head.length >= EXCERPT_HEAD_CHARS - 1 && out.head.length <= EXCERPT_HEAD_CHARS)
    assert.ok(out.tail.length >= EXCERPT_TAIL_CHARS - 1 && out.tail.length <= EXCERPT_TAIL_CHARS)
    assert.doesNotMatch(out.head + out.tail, /\p{Surrogate}/u)
  },
)

test("a kept output goes back to the model as the same bytes every time: its ends, its size, where the rest is", () => {
  const value = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, name: `row ${i}` })) }
  const out = trimToolOutput(value, sink())
  const call = { toolCallId: "c", name: "query", input: {}, status: "completed" as const, output: out }
  const read = toolResultOutput(resultOfFact(call))
  assert.deepEqual(read, toolResultOutput(resultOfFact({ ...call })))
  assert.ok(read.type === "text" && out.storage === "blob")
  const value0 = (JSON.parse(read.value) as { value: string }).value
  assert.ok(
    value0.startsWith(
      `[output of ${out.byteLength} bytes in ${out.totalLines} lines, kept whole as blob ${out.hash}; read_output`,
    ),
  )
  assert.ok(value0.endsWith(out.tail))
  assert.deepEqual(resultOfFact({ ...call, output: { storage: "inline", value: { ok: 1 } } }), {
    ok: true,
    value: { ok: 1 },
  })
  assert.deepEqual(
    toolResultOutput(
      resultOfFact({ ...call, status: "denied", output: undefined, error: { code: "denied", message: "not now" } }),
    ),
    { type: "error-text", value: JSON.stringify({ ok: false, code: "denied", message: "not now" }) },
  )
})

it.prop(
  "a kept output pages back whole: each page within its byte cap, a surrogate pair never split, the pages its text",
  { text: Schema.String, cap: Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 64 })) },
  ({ text, cap }) => {
    let offset: number | undefined = 0
    let back = ""
    while (offset !== undefined) {
      const page = pageOf(text, offset, cap)
      assert.ok(bytes(page.text) <= cap && page.length === text.length)
      assert.ok(page.text.length > 0 || text.length === 0)
      back += page.text
      offset = page.nextOffset
    }
    assert.equal(back, text)
  },
)

test("the fold places parts where the loop numbered them, follows only its own node, and settles tool calls", () => {
  const node = NodeId.make(4)
  const pending = { id: node, parent: null, input: { text: "q" }, status: "pending" as const, steps: [] }
  const events: ChatStreamEvent[] = [
    { kind: "change", node: pending, head: node, revision: "e.1" },
    { kind: "step", node, step: 0 },
    { kind: "reasoning", node, step: 0, part: 0, text: "", providerOptions: { a: { s: "0" } } },
    { kind: "reasoning", node, step: 0, part: 0, text: "hm", providerOptions: { a: { s: "1" } } },
    { kind: "text", node, step: 0, part: 1, text: "Hel" },
    { kind: "text", node: NodeId.make(9), step: 0, part: 1, text: "other" },
    { kind: "text", node, step: 0, part: 1, text: "lo" },
    { kind: "tool-input", node, step: 0, part: 2, toolCallId: "c1", name: "look" },
    { kind: "tool-call", node, step: 0, part: 2, toolCallId: "c1", name: "look", input: { q: 1 } },
    { kind: "tool-input", node, step: 0, part: 3, toolCallId: "c2", name: "look" },
    { kind: "tool-call", node, step: 0, part: 3, toolCallId: "c2", name: "look", input: { q: 2 } },
    { kind: "tool-input", node, step: 0, part: 4, toolCallId: "c3", name: "look" },
    { kind: "tool-start", node, step: 0, toolCallId: "c1" },
    {
      kind: "tool-end",
      node,
      step: 0,
      call: {
        toolCallId: "c1",
        name: "look",
        input: { q: 1 },
        status: "completed",
        output: { storage: "inline", value: 7 },
      },
    },
    { kind: "tool-start", node, step: 0, toolCallId: "c2" },
  ]
  const live = events.reduce(foldChatRun, chatRunStart)
  assert.deepEqual(
    live.turn!.steps[0].parts.map((p) => [p.type, p.type === "tool-call" ? p.call.status : p.text]),
    [
      ["reasoning", "hm"],
      ["text", "Hello"],
      ["tool-call", "completed"],
      ["tool-call", "running"],
      ["tool-call", "input"],
    ],
  )
  // a run cut short settles a call it never finished as aborted and keeps the reasoning's metadata
  const unrun = { code: "aborted", message: "the run ended before this call ran" }
  assert.deepEqual(settleSteps(live.turn!.steps), [
    {
      parts: [
        { type: "reasoning", text: "hm", providerOptions: { a: { s: "1" } } },
        { type: "text", text: "Hello" },
        {
          type: "tool-call",
          call: {
            toolCallId: "c1",
            name: "look",
            input: { q: 1 },
            status: "completed",
            output: { storage: "inline", value: 7 },
          },
        },
        {
          type: "tool-call",
          call: { toolCallId: "c2", name: "look", input: { q: 2 }, status: "aborted", error: unrun },
        },
        { type: "tool-call", call: { toolCallId: "c3", name: "look", input: null, status: "aborted", error: unrun } },
      ],
    },
  ])
  assert.deepEqual(foldChatRun(live, { kind: "change", dropped: [node], head: null, revision: "e.2" }), chatRunStart)
})

test("empty text and empty steps are not kept", () => {
  const steps: ChatLiveStep[] = [{ parts: [{ type: "text", text: "" }] }, { parts: [{ type: "text", text: "x" }] }]
  assert.deepEqual(settleSteps(steps), [{ parts: [{ type: "text", text: "x" }] }])
})

test("Run settings keep one shape: a setting set whole, taken off by null or by a value that means nothing", () => {
  const model = { provider: ProviderId.make("p"), model: ModelId.make("m") }
  const s: ChatSettings = applyChatSettingsPatch(
    {},
    {
      model,
      systemPrompt: "  ",
      sampling: { temperature: 0.7, stopSequences: [] },
      autoApply: false,
      agentPrompt: "  ",
    },
  )
  assert.deepEqual(s, { model, sampling: { temperature: 0.7 } })
  // what every store applies: blank prompts and default switches are taken off, as null is
  assert.deepEqual(
    normalizeChatSettingsPatch({
      systemPrompt: " ",
      autoApply: false,
      agentPrompt: "  ",
      effort: "low",
    }),
    {
      systemPrompt: null,
      autoApply: null,
      agentPrompt: null,
      effort: "low",
    },
  )
  assert.deepEqual(applyChatSettingsPatch(s, { sampling: { topP: 0.9 } }).sampling, { topP: 0.9 })
  assert.deepEqual(applyChatSettingsPatch(s, { sampling: null, model: null }), {})
  assert.deepEqual(applyChatSettingsPatch(s, { window: { ceiling: null } }), s)
  assert.deepEqual(applyChatSettingsPatch(s, { window: { ceiling: 8000 } }).window, { ceiling: 8000 })
  // the grant is no setting: a patch naming it does not reach it
  const decoded = Schema.decodeUnknownSync(ChatSettingsPatch)({ effort: null, grant: { scope: "all" } })
  assert.deepEqual(decoded, { effort: null })
})

test("a caller's command names the head when it leaves the node out, and nothing on an empty conversation", () => {
  const retry = decodeChatCommand({ kind: "retry" })
  assert.deepEqual(chatCommandAt(retry, NodeId.make(3)), { kind: "retry", node: NodeId.make(3) })
  assert.throws(() => chatCommandAt(retry, null), Rejected)
  assert.throws(() => decodeChatCommand({ kind: "send" }))
  assert.deepEqual(decodeChatFrame({ kind: "run", runId: "r1" }), { kind: "run", runId: "r1" })
})

test("the wire's doors: an opening, a stop, a question and its answer, a failure", () => {
  const open = Schema.decodeUnknownSync(ChatOpen)({ input: { text: "Hi." }, settings: {}, requestId: "r-1" })
  assert.deepEqual(open, { input: { text: "Hi." }, settings: {}, requestId: "r-1" })
  assert.throws(() => Schema.decodeUnknownSync(ChatOpen)({ input: { text: "Hi." }, requestId: "" }))
  assert.deepEqual(Schema.decodeUnknownSync(ChatStop)({}), {})
  assert.deepEqual(Schema.decodeUnknownSync(ChatStopped)({ stopped: "halted" }), { stopped: "halted" })
  assert.deepEqual(
    ["send", "retry", "edit", "supply", "checkout", "drop"].filter((kind) => runs({ kind: kind as never })),
    ["send", "retry", "edit"],
  )
  const failure = Schema.decodeUnknownSync(ChatFailure)({ code: "upstream", message: "overloaded" })
  assert.deepEqual(decodeChatFrame({ kind: "error", ...failure }), { kind: "error", ...failure })
  const question = {
    kind: "approval",
    toolCallId: "c1",
    op: "cards.save",
    title: "Save a card",
    because: "mutatesAsset",
    input: { q: 1 },
  }
  const attach = { kind: "attach", runId: "r1", turn: null, asks: [{ ask: "1", question }] }
  assert.deepEqual(decodeChatFrame(attach), attach)
  assert.deepEqual(Schema.decodeUnknownSync(ChatAnswer)({ kind: "approval", approve: false }), {
    kind: "approval",
    approve: false,
  })
})

test("choice frames require one to four questions and decode a free-text answer", () => {
  const frame = (length: number) => ({
    kind: "ask",
    ask: "q",
    runId: "r",
    question: {
      kind: "choice",
      toolCallId: "call",
      items: Array.from({ length }, (_, i) => ({ id: String(i), question: "Why?", options: [] })),
    },
  })
  for (const n of [0, 5]) assert.throws(() => decodeChatFrame(frame(n)))
  for (const n of [1, 4]) assert.deepEqual(decodeChatFrame(frame(n)), frame(n))
  const answer = { kind: "choice", answers: { 0: { selected: [], freeText: "Your idea" } } }
  assert.deepEqual(Schema.decodeUnknownSync(ChatAnswer)(answer), answer)
})
