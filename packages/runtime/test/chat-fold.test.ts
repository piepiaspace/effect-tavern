// The pure half of free chat (#352): the one fold a live reader and the persisted node both read, the steps a node keeps
// once a run settles, a tool's output kept bounded and read back the same way every time, and the Run settings in
// their one stored shape.
import { it } from "@effect/vitest"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { EXCERPT_HEAD_CHARS, EXCERPT_TAIL_CHARS, INLINE_TOOL_RESULT_BYTES, type ChatSettings } from "../src/chat.ts"
import { chatRunStart, foldChatRun, settleSteps, toolOutputForModel, trimToolOutput } from "../src/chat-fold.ts"
import {
  applyChatSettingsPatch,
  ChatAnswer,
  ChatFailure,
  ChatOpen,
  chatCommandAt,
  ChatStop,
  ChatStopped,
  decodeChatCommand,
  decodeChatFrame,
  decodeChatSettingsPatch,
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

test("a kept output is read back as the same bytes every time: its ends, its size, where the rest is", () => {
  const value = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, name: `row ${i}` })) }
  const out = trimToolOutput(value, sink())
  const call = { toolCallId: "c", name: "query", input: {}, status: "completed" as const, output: out }
  const read = toolOutputForModel(call)
  assert.deepEqual(read, toolOutputForModel({ ...call }))
  assert.ok(read.type === "text" && out.storage === "blob")
  assert.ok(
    read.value.startsWith(
      `[output of ${out.byteLength} bytes in ${out.totalLines} lines, kept whole as blob ${out.hash}`,
    ),
  )
  assert.ok(read.value.endsWith(out.tail))
  assert.deepEqual(toolOutputForModel({ ...call, output: { storage: "inline", value: { ok: 1 } } }), {
    type: "json",
    value: { ok: 1 },
  })
  assert.deepEqual(
    toolOutputForModel({ ...call, status: "denied", output: undefined, error: { code: "denied", message: "not now" } }),
    { type: "error-text", value: "denied: denied: not now" },
  )
})

test("the fold opens, grows and closes parts by stream id, follows only its own node, and settles tool calls", () => {
  const node = NodeId.make(4)
  const pending = { id: node, parent: null, input: { text: "q" }, status: "pending" as const, steps: [] }
  const events: ChatStreamEvent[] = [
    { kind: "change", node: pending, head: node, revision: "e.1" },
    { kind: "step", node, step: 0 },
    { kind: "part", node, step: 0, part: { type: "reasoning-start", id: "r" } },
    {
      kind: "part",
      node,
      step: 0,
      part: { type: "reasoning-delta", id: "r", text: "hm", providerMetadata: { a: { s: "1" } } },
    },
    { kind: "part", node, step: 0, part: { type: "text-delta", id: "t", text: "Hel" } },
    { kind: "part", node: NodeId.make(9), step: 0, part: { type: "text-delta", id: "t", text: "other" } },
    { kind: "part", node, step: 0, part: { type: "text-delta", id: "t", text: "lo" } },
    { kind: "tool-start", node, step: 0, toolCallId: "c1", name: "look", input: { q: 1 } },
    { kind: "tool-start", node, step: 0, toolCallId: "c2", name: "look", input: { q: 2 } },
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
  ]
  const live = events.reduce(foldChatRun, chatRunStart)
  assert.deepEqual(
    live.turn!.steps[0].parts.map((p) => [p.type, p.type === "tool-call" ? p.call.status : p.text]),
    [
      ["reasoning", "hm"],
      ["text", "Hello"],
      ["tool-call", "completed"],
      ["tool-call", "running"],
    ],
  )
  // a run cut short settles a call still running as aborted and keeps the reasoning's metadata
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
        { type: "tool-call", call: { toolCallId: "c2", name: "look", input: { q: 2 }, status: "aborted" } },
      ],
    },
  ])
  assert.deepEqual(foldChatRun(live, { kind: "change", dropped: [node], head: null, revision: "e.2" }), chatRunStart)
})

test("empty text and empty steps are not kept", () => {
  const steps: ChatLiveStep[] = [
    { parts: [{ type: "text", id: "a", text: "" }] },
    { parts: [{ type: "text", text: "x" }] },
  ]
  assert.deepEqual(settleSteps(steps), [{ parts: [{ type: "text", text: "x" }] }])
})

test("Run settings keep one shape: a clear goes back to inheriting, equal settings are equal JSON", () => {
  const model = { provider: ProviderId.make("p"), model: ModelId.make("m") }
  const s: ChatSettings = applyChatSettingsPatch(
    {},
    { model, systemPrompt: "  ", sampling: { temperature: 0.7, stopSequences: [] }, enabledToolGroups: [] },
  )
  assert.deepEqual(s, { model, sampling: { temperature: 0.7 } })
  assert.deepEqual(applyChatSettingsPatch(s, { sampling: { temperature: null }, model: null }), {})
  assert.deepEqual(applyChatSettingsPatch(s, { window: { ceiling: null } }), s)
  assert.deepEqual(applyChatSettingsPatch(s, { window: { ceiling: 8000 } }).window, { ceiling: 8000 })
})

test("a caller's command names the head when it leaves the node out, and nothing on an empty conversation", () => {
  const retry = decodeChatCommand({ kind: "retry" })
  assert.deepEqual(chatCommandAt(retry, NodeId.make(3)), { kind: "retry", node: NodeId.make(3) })
  assert.throws(() => chatCommandAt(retry, null), Rejected)
  assert.throws(() => decodeChatCommand({ kind: "send" }))
  assert.deepEqual(decodeChatFrame({ kind: "run", runId: "r1" }), { kind: "run", runId: "r1" })
})

test("the wire's doors: an opening, a stop, a settings patch that cannot reach the grant, a failure", () => {
  const open = Schema.decodeUnknownSync(ChatOpen)({ input: { text: "Hi." }, settings: {}, requestId: "r-1" })
  assert.deepEqual(open, { input: { text: "Hi." }, settings: {}, requestId: "r-1" })
  assert.throws(() => Schema.decodeUnknownSync(ChatOpen)({ input: { text: "Hi." }, requestId: "" }))
  assert.deepEqual(Schema.decodeUnknownSync(ChatStop)({}), {})
  assert.deepEqual(Schema.decodeUnknownSync(ChatStopped)({ stopped: "halted" }), { stopped: "halted" })
  assert.deepEqual(decodeChatSettingsPatch({ effort: null, grant: { scope: "all" } }), { effort: null })
  assert.deepEqual(
    ["send", "retry", "edit", "supply", "checkout", "drop"].filter((kind) => runs({ kind: kind as never })),
    ["send", "retry", "edit"],
  )
  const failure = Schema.decodeUnknownSync(ChatFailure)({ code: "upstream", message: "overloaded" })
  assert.deepEqual(decodeChatFrame({ kind: "error", ...failure }), { kind: "error", ...failure })
  const question = { toolCallId: "c1", toolName: "look", summary: "look up q", inputPreview: { q: 1 } }
  const attach = { kind: "attach", runId: "r1", turn: null, asks: [{ ask: "1", question }] }
  assert.deepEqual(decodeChatFrame(attach), attach)
  assert.deepEqual(Schema.decodeUnknownSync(ChatAnswer)({ runId: "r1", ask: "1", approve: false }), {
    runId: "r1",
    ask: "1",
    approve: false,
  })
})
