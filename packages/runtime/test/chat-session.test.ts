// Free chat's runtime (#352 M1.2), on fake models in memory: a chat is naked by default (no RP material reaches the
// model, no knob nobody set is sent), inherits its connection's own effort and cap and overrides them per conversation,
// streams text and reasoning and sends the reasoning's provider metadata back, freezes what each request ran with onto
// its node (two siblings under one parent keep two snapshots), sends a long first line whole, settles every way a run
// ends (stopped, truncated, failed, the error as the upstream said it), refuses what cannot go before anything is
// written, and keeps a tool's output in the bounded form it sends back.
import { it } from "@effect/vitest"
import { fake, fakeText, ModelError, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import {
  chatTurnBlobHashes,
  INLINE_TOOL_RESULT_BYTES,
  type ChatModelPair,
  type ChatSettings,
  type ChatTurn,
} from "../src/chat.ts"
import type { ChatExecutor, ChatLoopEvent } from "../src/chat-execute.ts"
import { chatRunStart, foldChatRun, trimToolOutput } from "../src/chat-fold.ts"
import { ChatFrame, type ChatCommand, type ChatStreamEvent } from "../src/chat-protocol.ts"
import { makeChatSession, memoryChatStore, type ChatEvent, type ChatSession } from "../src/chat-session.ts"
import type { Hat } from "../src/fragment.ts"
import { HatId, ModelId, NodeId, ProviderId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { Rejected } from "../src/rejected.ts"
import { hashUtf8 } from "../src/storage.ts"

const pair = (p: string, m: string): ChatModelPair => ({ provider: ProviderId.make(p), model: ModelId.make(m) })
const MAIN = pair("vendor", "main")
const OTHER = pair("vendor", "other")
const key = (p: ChatModelPair) => `${p.provider}/${p.model}`
/** Models by pair, the main one answering a conversation that names none; every request each one is asked, kept. */
const models = (by: Record<string, Model>) => ({
  resolve: (p: ChatModelPair | undefined) => {
    const chosen = p ?? MAIN
    const model = by[key(chosen)]
    if (!model) throw new Error(`no model ${key(chosen)}`)
    return { pair: chosen, model }
  },
})
const recording = (reply: (o: FakeCall) => FakeReply = () => ({ text: "Hello." }), over: Partial<Model> = {}) => {
  const asked: FakeCall[] = []
  const model: Model = { ...fake((o) => (asked.push(o), reply(o))), ...over }
  return { asked, model }
}
const run = (S: ChatSession, command: ChatCommand, signal = makeSignal().signal) =>
  Stream.runCollect(S.perform(command, signal))
const send = (S: ChatSession, text: string, parent?: number | null) =>
  run(S, {
    kind: "send",
    input: { text },
    ...(parent !== undefined && { parent: parent === null ? null : NodeId.make(parent) }),
  })
const node = (S: ChatSession, id: number): ChatTurn => Log.get(S.log, NodeId.make(id))
const prose = (t: ChatTurn) =>
  t.steps
    .flatMap((s) => s.parts)
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
const reader = (events: readonly ChatEvent[]) =>
  events.filter((e): e is ChatStreamEvent => e.kind !== "exchange" && e.kind !== "call")

it.effect("a naked chat sends the line alone: no system message, no RP material, no knob nobody set", () =>
  Effect.gen(function* () {
    const main = recording()
    const store = memoryChatStore()
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: { ...main.model, hat: "routing-hat" } }) })
    yield* send(S, "Hi there.")
    const [o] = main.asked
    assert.deepEqual(
      o.prompt.map((m) => [m.role, fakeText(m)]),
      [["user", "Hi there."]],
    )
    assert.deepEqual(
      [o.temperature, o.topP, o.maxOutputTokens, o.stopSequences, o.providerOptions?.compat],
      [undefined, undefined, undefined, undefined, undefined],
    )
    const t = node(S, 0)
    assert.deepEqual(t.run, { provider: MAIN.provider, model: MAIN.model, hasSystemPrompt: false, windowCeiling: null })
    assert.deepEqual([t.status, prose(t), t.parent, S.log.head], ["generated", "Hello.", null, NodeId.make(0)])
    assert.deepEqual(store.saved?.nodes, [t])
  }),
)

it.effect("the connection's own effort and cap are inherited, and the conversation's settings override them", () =>
  Effect.gen(function* () {
    const main = recording(undefined, { effort: "high", maxOutputTokens: 2048 })
    const other = recording()
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model, [key(OTHER)]: other.model }) })
    assert.deepEqual(S.inherited(), { model: MAIN, effort: "high", maxOutputTokens: 2048 })
    yield* send(S, "One.")
    assert.deepEqual(
      [main.asked[0].maxOutputTokens, main.asked[0].providerOptions?.compat],
      [2048, { reasoningEffort: "high" }],
    )
    assert.deepEqual([node(S, 0).run?.effort, node(S, 0).run?.sampling], ["high", { maxOutputTokens: 2048 }])
    S.patchSettings({
      model: OTHER,
      systemPrompt: "Be terse.",
      effort: "low",
      sampling: { temperature: 0.3, maxOutputTokens: 512, stopSequences: ["END"] },
    })
    yield* send(S, "Two.")
    const [o] = other.asked
    assert.deepEqual(
      o.prompt.map((m) => [m.role, fakeText(m)]),
      [
        ["system", "Be terse."],
        ["user", "One."],
        ["assistant", "Hello."],
        ["user", "Two."],
      ],
    )
    assert.deepEqual(
      [o.temperature, o.topP, o.maxOutputTokens, o.stopSequences, o.providerOptions?.compat],
      [0.3, undefined, 512, ["END"], { reasoningEffort: "low" }],
    )
    assert.deepEqual(node(S, 1).run, {
      provider: OTHER.provider,
      model: OTHER.model,
      hasSystemPrompt: true,
      systemPromptPreview: "Be terse.",
      effort: "low",
      sampling: { temperature: 0.3, maxOutputTokens: 512, stopSequences: ["END"] },
      windowCeiling: null,
    })
    // a knob cleared goes back to unsent
    S.patchSettings({ sampling: { temperature: null, stopSequences: null }, effort: null })
    assert.deepEqual(S.settings, { model: OTHER, systemPrompt: "Be terse.", sampling: { maxOutputTokens: 512 } })
  }),
)

it.live("text and reasoning stream as they are written, and the reasoning's provider metadata goes back", () =>
  Effect.gen(function* () {
    const signature = { compat: { signature: "sig-1" } }
    const main = recording(
      (o) =>
        o.prompt.length === 1
          ? { text: "The answer is forty-two.", reasoning: "Let me think it through.", reasoningMetadata: signature }
          : { text: "Again." },
      { reasoningBack: true },
    )
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    const events = yield* send(S, "Why?")
    const parts = reader(events).flatMap((e) => (e.kind === "part" ? [e.part.type] : []))
    assert.ok(parts.filter((p) => p === "text-delta").length > 1, "text streams in pieces")
    assert.ok(parts.indexOf("reasoning-delta") < parts.indexOf("text-delta"))
    const t = node(S, 0)
    assert.deepEqual(t.steps, [
      {
        parts: [
          { type: "reasoning", text: "Let me think it through.", providerOptions: signature },
          { type: "text", text: "The answer is forty-two." },
        ],
      },
    ])
    // every frame crosses the wire as itself, and what a late reader folds from them is what the node keeps
    const wire = reader(events).map((e) => Schema.decodeUnknownSync(ChatFrame)(JSON.parse(JSON.stringify(e))))
    assert.deepEqual(wire, reader(events))
    const live = reader(events).reduce(foldChatRun, chatRunStart)
    assert.deepEqual(live.turn, t)
    yield* send(S, "And?")
    const back = main.asked[1].prompt[1]
    assert.equal(back.role, "assistant")
    assert.deepEqual(JSON.parse(JSON.stringify(back.content)), [
      { type: "reasoning", text: "Let me think it through.", providerOptions: signature },
      { type: "text", text: "The answer is forty-two." },
    ])
  }),
)

it.effect("a retry under the same parent after the settings changed keeps both runs' snapshots", () =>
  Effect.gen(function* () {
    const main = recording(() => ({ text: "From main." }))
    const other = recording(() => ({ text: "From other." }))
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model, [key(OTHER)]: other.model }) })
    yield* send(S, "Compare.")
    S.patchSettings({ model: OTHER, systemPrompt: "Answer as a poet." })
    yield* run(S, { kind: "retry", node: NodeId.make(0) })
    const [a, b] = Log.children(S.log, null)
    assert.deepEqual(
      [a.id, b.id, b.parent, b.sibling, b.input, S.log.head],
      [0, 1, null, "retry", { text: "Compare." }, NodeId.make(1)],
    )
    assert.deepEqual([a.run?.model, a.run?.hasSystemPrompt, prose(a)], [MAIN.model, false, "From main."])
    assert.deepEqual([b.run?.model, b.run?.hasSystemPrompt, prose(b)], [OTHER.model, true, "From other."])
    yield* run(S, { kind: "edit", node: NodeId.make(1), input: { text: "Compare again." } })
    assert.deepEqual(
      [node(S, 2).parent, node(S, 2).sibling, other.asked.at(-1)?.prompt.map(fakeText).at(-1)],
      [null, "edit", "Compare again."],
    )
  }),
)

it.effect("a long system prompt goes out whole and rides its snapshot by hash, kept with the node", () =>
  Effect.gen(function* () {
    const prompt = "You are a careful reader. ".repeat(400)
    const main = recording()
    const store = memoryChatStore({ systemPrompt: prompt })
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "Read.")
    assert.equal(fakeText(main.asked[0].prompt[0]), prompt)
    const run = node(S, 0).run!
    assert.deepEqual(
      [
        run.hasSystemPrompt,
        run.systemPromptHash,
        store.blobs.get(hashUtf8(prompt)),
        prompt.startsWith(run.systemPromptPreview ?? "-"),
      ],
      [true, hashUtf8(prompt), prompt, true],
    )
    assert.ok((run.systemPromptPreview ?? "").length < prompt.length)
  }),
)

it.effect("a 70k-token first line goes out whole, and a long past is cut only under a ceiling the chat set", () =>
  Effect.gen(function* () {
    const long = "字".repeat(56_000) // 70k tokens by the estimate (tokens.ts)
    const main = recording()
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, long)
    assert.equal(fakeText(main.asked[0].prompt[0]), long)
    yield* send(S, "two")
    yield* send(S, "three")
    assert.equal(main.asked[2].prompt.length, 5)
    S.patchSettings({ window: { ceiling: 1000 } })
    yield* send(S, "four")
    const cut = main.asked[3].prompt.map(fakeText)
    assert.deepEqual(cut, ["two", "Hello.", "three", "Hello.", "four"])
    assert.equal(node(S, 3).run?.windowCeiling, 1000)
  }),
)

it.live("a Stop keeps what was written as stopped; a Stop before the node leaves nothing", () =>
  Effect.gen(function* () {
    const main = recording(() => ({ text: "One two three four five six seven eight nine ten.", delay: 5 }))
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    const { signal, send: say } = makeSignal()
    yield* Stream.runForEach(S.perform({ kind: "send", input: { text: "Count." } }, signal), (e) =>
      Effect.sync(() => {
        if (e.kind === "part" && e.part.type === "text-delta") say({ kind: "stop" })
      }),
    )
    const t = node(S, 0)
    assert.equal(t.status, "stopped")
    assert.ok(prose(t).length > 0 && prose(t).length < 50, prose(t))
    const early = makeSignal()
    early.send({ kind: "stop" })
    yield* Stream.runDrain(S.perform({ kind: "send", input: { text: "Never." } }, early.signal))
    assert.deepEqual([S.log.nodes.size, main.asked.length], [1, 1])
  }),
)

it.effect("an upstream length or filter cut is truncated with what it wrote; a failure passes through as said", () =>
  Effect.gen(function* () {
    const replies: FakeReply[] = [
      { text: "Cut off mid", cut: true },
      { text: "Blocked", finishReason: "content-filter" },
    ]
    const main = recording(() => {
      const next = replies.shift()
      if (next) return next
      throw Object.assign(new Error("prompt is too long: 250000 tokens > 200000 maximum"), {
        name: "AI_APICallError",
        statusCode: 400,
        url: "https://api.example.invalid/v1/messages",
        responseBody: '{"error":{"message":"prompt is too long"}}',
        isRetryable: false,
      })
    })
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "a")
    yield* send(S, "b")
    assert.deepEqual(
      [0, 1].map((i) => [node(S, i).status, prose(node(S, i)), node(S, i).fault?.message.includes("cut off")]),
      [
        ["truncated", "Cut off mid", true],
        ["truncated", "Blocked", true],
      ],
    )
    const exit = yield* Effect.exit(send(S, "c"))
    assert.ok(Exit.isFailure(exit))
    const failed = node(S, 2)
    assert.deepEqual([failed.status, failed.fault?.status], ["failed", 400])
    assert.match(failed.fault?.body ?? "", /prompt is too long/)
    // asked again with nothing written and nothing after it: in place
    replies.push({ text: "Now it fits." })
    yield* run(S, { kind: "retry", node: NodeId.make(2) })
    assert.deepEqual(
      [S.log.nodes.size, node(S, 2).status, prose(node(S, 2)), node(S, 2).fault],
      [3, "generated", "Now it fits.", undefined],
    )
  }),
)

it.effect("what cannot go is refused before anything is written: a protocol conflict, a missing hat, no model", () =>
  Effect.gen(function* () {
    const main = recording(undefined, { format: "anthropic" })
    const store = memoryChatStore({ effort: "high", sampling: { temperature: 0.5 } } satisfies ChatSettings)
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: main.model }) })
    const conflict = yield* Effect.flip(send(S, "Hi."))
    assert.equal(conflict._tag, "tavern/ProtocolConflict")
    S.patchSettings({ sampling: null, hat: HatId.make("gone") })
    const hatless = yield* Effect.flip(send(S, "Hi."))
    assert.match(hatless.message, /no hat gone/)
    const none = makeChatSession({ models: models({}) })
    const unresolved = yield* Effect.exit(send(none, "Hi."))
    assert.ok(Exit.isFailure(unresolved))
    assert.deepEqual([S.log.nodes.size, none.log.nodes.size, main.asked.length, store.saved], [0, 0, 0, undefined])
    assert.deepEqual(none.inherited(), { model: null })
  }),
)

it.effect("a chosen hat wears its slots around the conversation; a hat delivering through its tool refuses tools", () =>
  Effect.gen(function* () {
    const hat: Hat = {
      id: HatId.make("h"),
      name: "Shell",
      narrate: {
        lead: [{ role: "system", text: "LEAD" }],
        head: [{ role: "system", text: "HEAD" }],
        turn: [{ role: "user", text: "TURN" }],
        tail: [{ role: "system", text: "TAIL" }],
      },
    }
    const main = recording()
    const S = makeChatSession({
      store: memoryChatStore({ hat: hat.id, systemPrompt: "SYS" }),
      models: models({ [key(MAIN)]: main.model }),
      hat: (id) => (id === hat.id ? hat : undefined),
    })
    yield* send(S, "LINE")
    assert.deepEqual(main.asked[0].prompt.map(fakeText), ["LEAD", "SYS", "HEAD", "TURN", "LINE", "TAIL"])
    assert.equal(node(S, 0).run?.hat, hat.id)
    const tooled = makeChatSession({
      store: memoryChatStore({ hat: hat.id }),
      models: models({ [key(MAIN)]: main.model }),
      hat: () => ({ ...hat, deliver: "tool" }),
      tools: () => ({
        lookup: { description: "d", inputSchema: {} as never, execute: async () => ({ ok: true, value: 1 }) },
      }),
    })
    const refused = yield* Effect.flip(send(tooled, "Hi."))
    assert.match(refused.message, /delivers the whole reply through its own tool/)
    assert.deepEqual([tooled.log.nodes.size, main.asked.length], [0, 1])
  }),
)

it.effect("a tool's output is kept bounded, filed whole by hash with its node, and sent back as kept", () =>
  Effect.gen(function* () {
    const big = "log line\n".repeat(4000)
    const seen: (readonly unknown[])[] = []
    const loop: ChatExecutor = ({ blobs, messages }) => {
      seen.push(messages)
      if (seen.length > 1)
        return Stream.make<ChatLoopEvent[]>({ kind: "step-start", step: 0 }, { kind: "done", finishReason: "stop" })
      const output = trimToolOutput(big, blobs)
      return Stream.make<ChatLoopEvent[]>(
        { kind: "step-start", step: 0 },
        { kind: "part", step: 0, part: { type: "text-start", id: "a" } },
        { kind: "part", step: 0, part: { type: "text-delta", id: "a", text: "Reading the log." } },
        { kind: "tool-start", step: 0, toolCallId: "t1", name: "read_log", input: { file: "x" } },
        {
          kind: "tool-end",
          step: 0,
          call: { toolCallId: "t1", name: "read_log", input: { file: "x" }, status: "completed", output },
        },
        { kind: "step-start", step: 1 },
        { kind: "part", step: 1, part: { type: "text-delta", id: "b", text: "Done." } },
        { kind: "done", finishReason: "stop" },
      )
    }
    const store = memoryChatStore()
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: recording().model }), execute: loop })
    yield* send(S, "Read it.")
    const [first, second] = node(S, 0).steps
    const call = first.parts[1]
    assert.ok(call.type === "tool-call" && call.call.output?.storage === "blob")
    assert.deepEqual(
      [
        call.call.output.hash,
        call.call.output.byteLength > INLINE_TOOL_RESULT_BYTES,
        store.blobs.get(call.call.output.hash),
      ],
      [hashUtf8(big), true, big],
    )
    assert.deepEqual(second, { parts: [{ type: "text", text: "Done." }] })
    assert.deepEqual(
      chatTurnBlobHashes(node(S, 0)).filter((h) => !store.blobs.has(h)),
      [],
    )
    yield* send(S, "Again.")
    const back = JSON.stringify(seen[1])
    assert.match(back, /kept whole as blob/)
    assert.equal(back.includes(big), false)
  }),
)

it.effect(
  "a run a process left pending is failed when the conversation opens; supply, checkout and drop write at once",
  () =>
    Effect.gen(function* () {
      const store = memoryChatStore()
      const pending: ChatTurn = {
        id: NodeId.make(0),
        parent: null,
        input: { text: "hi" },
        status: "pending",
        steps: [],
      }
      store.saved = { nodes: [pending], head: NodeId.make(0), next: NodeId.make(1) }
      const S = makeChatSession({ store, models: models({ [key(MAIN)]: recording().model }) })
      assert.equal(node(S, 0).status, "failed")
      const before = S.revision()
      yield* run(S, { kind: "supply", node: NodeId.make(0), text: "My own reply." })
      assert.deepEqual(
        [node(S, 1).status, node(S, 1).sibling, prose(node(S, 1))],
        ["supplied", "edit", "My own reply."],
      )
      assert.notEqual(S.revision(), before)
      yield* run(S, { kind: "checkout", node: NodeId.make(0) })
      assert.equal(S.log.head, NodeId.make(0))
      yield* run(S, { kind: "drop", node: NodeId.make(0) })
      assert.deepEqual([[...S.log.nodes.keys()], S.log.head], [[NodeId.make(1)], NodeId.make(1)])
    }),
)

it.live(
  "the gate's adapter: written once the node is, a stop before it leaves nothing, a failure as readers read it",
  () =>
    Effect.gen(function* () {
      const main = recording()
      const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
      const command = S.command({ kind: "send", input: { text: "Hi." } })
      const written = S.adapter.written(command)
      assert.equal(written(), false)
      const seen: boolean[] = []
      yield* Stream.runForEach(S.adapter.run(command, makeSignal().signal), (e) =>
        Effect.sync(() => {
          if (e.kind === "change") seen.push(written())
        }),
      )
      assert.deepEqual([seen[0], written(), command], [true, true, { kind: "send", input: { text: "Hi." } }])
      // the door names the head for a command that leaves its node out, and refuses a revision moved past
      assert.deepEqual(S.command({ kind: "retry", expectedRevision: S.revision() }), {
        kind: "retry",
        node: NodeId.make(0),
        expectedRevision: S.revision(),
      })
      assert.throws(() => S.command({ kind: "retry", expectedRevision: "stale.0" }), /moved on/)
      const fault = S.adapter.fault(
        chatRunStart,
        5,
        Cause.fail(new ModelError({ message: "x", cause: new Error("x") })),
      )
      assert.deepEqual([fault.kind, fault.at, typeof fault.message], ["error", 5, "string"])
      assert.deepEqual(S.adapter.fault(chatRunStart, 6, Cause.fail(new Rejected({ message: "no hat h" }))), {
        kind: "error",
        message: "no hat h",
        at: 6,
      })
    }),
)
