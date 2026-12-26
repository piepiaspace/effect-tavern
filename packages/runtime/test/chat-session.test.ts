// Free chat's runtime (#352), on fake models in memory: a chat is naked by default (no RP material reaches the model, no
// knob nobody set is sent), inherits its connection's own effort and cap and overrides them per conversation, streams
// text and reasoning and sends the reasoning's provider metadata back, freezes what each request ran with onto its node
// (two siblings under one parent keep two snapshots), sends a long first line whole, settles every way a run ends
// (stopped, truncated, failed, the error as the upstream said it), and refuses what cannot go before anything is
// written. Tools, approvals and kept outputs: chat-tools.test.ts.
import { it } from "@effect/vitest"
import { fake, fakeText, ModelError, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import type { ChatModelPair, ChatSettings, ChatTurn } from "../src/chat.ts"
import { chatRunStart, foldChatRun } from "../src/chat-fold.ts"
import {
  ChatFrame,
  type ChatCommand,
  type ChatAnswer,
  type ChatQuestion,
  type ChatStreamEvent,
} from "../src/chat-protocol.ts"
import { makeChatSession, type ChatEvent, type ChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import { catalog } from "../src/catalog/registry.ts"
import type { Hat } from "../src/fragment.ts"
import { HatId, ModelId, NodeId, ProviderId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { Rejected } from "../src/rejected.ts"
import { makeRunGate } from "../src/run-gate.ts"
import { makeRunSignal } from "../src/run-signal.ts"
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
const signalled = () => makeRunSignal<ChatQuestion, ChatAnswer>()
/** A store holding `settings`, as a conversation opened on them. */
const seeded = (settings: ChatSettings) => {
  const store = createChatStore()
  store.settings.patch(settings)
  return store
}
const run = (S: ChatSession, command: ChatCommand, signal = signalled().signal) =>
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
    const store = createChatStore()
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
    assert.deepEqual(t.run, {
      mode: "playground",
      format: "openai-compatible",
      provider: MAIN.provider,
      model: MAIN.model,
      hasSystemPrompt: false,
      windowCeiling: null,
    })
    assert.deepEqual([t.status, prose(t), t.parent, S.log.head], ["generated", "Hello.", null, NodeId.make(0)])
    assert.deepEqual(store.read()?.nodes, [t])
  }),
)

it.effect("chat sampling follows the chosen connection without pinning its defaults to the conversation", () =>
  Effect.gen(function* () {
    const main = recording(undefined, { chatSampling: { temperature: 0, topP: 0.8 } })
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "One.")
    assert.deepEqual([main.asked[0].temperature, main.asked[0].topP], [0, 0.8])
    assert.deepEqual(node(S, 0).run?.sampling, { temperature: 0, topP: 0.8 })
    assert.deepEqual(S.settings, {})
    S.patchSettings({ sampling: { temperature: 1 } })
    yield* send(S, "Two.")
    assert.deepEqual([main.asked[1].temperature, main.asked[1].topP], [1, 0.8])
    assert.deepEqual(node(S, 1).run?.sampling, { temperature: 1, topP: 0.8 })
  }),
)

it.effect("thinking suppresses inherited sampling only on protocols that cannot send it", () =>
  Effect.gen(function* () {
    const main = recording(undefined, { format: "anthropic", chatSampling: { temperature: 0.8 }, effort: "high" })
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "Think.")
    assert.equal(main.asked[0].temperature, undefined)
    assert.equal(node(S, 0).run?.sampling, undefined)
    S.patchSettings({ effort: "off" })
    yield* send(S, "Again.")
    assert.equal(main.asked[1].temperature, 0.8)
    S.patchSettings({ effort: "low", sampling: { topP: 0.4 } })
    assert.equal((yield* Effect.flip(send(S, "Conflict.")))._tag, "tavern/ProtocolConflict")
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
      mode: "playground",
      format: "openai-compatible",
      provider: OTHER.provider,
      model: OTHER.model,
      hasSystemPrompt: true,
      systemPromptPreview: "Be terse.",
      effort: "low",
      sampling: { temperature: 0.3, maxOutputTokens: 512, stopSequences: ["END"] },
      windowCeiling: null,
    })
    // a setting is set whole: knobs left out go back to unsent
    S.patchSettings({ sampling: { maxOutputTokens: 512 }, effort: null })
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
    const parts = reader(events).flatMap((e) => (e.kind === "text" || e.kind === "reasoning" ? [e.kind] : []))
    assert.ok(parts.filter((p) => p === "text").length > 1, "text streams in pieces")
    assert.ok(parts.indexOf("reasoning") < parts.indexOf("text"))
    const t = node(S, 0)
    const thought = t.steps[0].parts[0]
    assert.ok(thought.type === "reasoning" && thought.ms !== undefined)
    assert.deepEqual(t.steps, [
      {
        parts: [
          { type: "reasoning", ms: thought.ms, text: "Let me think it through.", providerOptions: signature },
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
    const store = seeded({ systemPrompt: prompt })
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "Read.")
    assert.equal(fakeText(main.asked[0].prompt[0]), prompt)
    const run = node(S, 0).run!
    assert.deepEqual(
      [
        run.hasSystemPrompt,
        run.systemPromptHash,
        store.readBlobs([hashUtf8(prompt)]).get(hashUtf8(prompt)),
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

it.live("removal and shutdown leave no late writes; a surviving pending turn recovers as failed", () =>
  Effect.forEach(
    ["remove", "shutdown"],
    (action) =>
      Effect.gen(function* () {
        const store = createChatStore()
        const main = recording(() => ({ text: "This answer is still streaming.", delay: 5 }))
        const options = { store, models: models({ [key(MAIN)]: main.model }) }
        const session = makeChatSession(options)
        const gate = makeRunGate(session.adapter)
        const events = gate.begin(session.command({ kind: "send", input: { text: "Hi." } }))
        yield* Stream.runForEach(events, (event) => {
          if (event.kind !== "text") return Effect.void
          if (action === "shutdown") return gate.close
          gate.abort()
          return Effect.void
        })
        yield* gate.close
        assert.equal(node(session, 0).status, "pending")
        assert.equal(store.calls.length, 0)
        if (action === "shutdown") assert.equal(node(makeChatSession(options), 0).status, "failed")
      }),
    { discard: true },
  ),
)

it.live("a Stop keeps what was written as stopped; a Stop before the node leaves nothing", () =>
  Effect.gen(function* () {
    const main = recording(() => ({ text: "One two three four five six seven eight nine ten.", delay: 5 }))
    const S = makeChatSession({ models: models({ [key(MAIN)]: main.model }) })
    const { signal, stop } = signalled()
    yield* Stream.runForEach(S.perform({ kind: "send", input: { text: "Count." } }, signal), (e) =>
      Effect.sync(() => {
        if (e.kind === "text") stop()
      }),
    )
    const t = node(S, 0)
    assert.equal(t.status, "stopped")
    assert.ok(prose(t).length > 0 && prose(t).length < 50, prose(t))
    const early = signalled()
    early.stop()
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
    const store = createChatStore()
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: main.model }) })
    yield* send(S, "a")
    yield* send(S, "b")
    assert.deepEqual(
      [0, 1].map((i) => [node(S, i).status, prose(node(S, i)), node(S, i).truncation, node(S, i).fault]),
      [
        ["truncated", "Cut off mid", "output_tokens", undefined],
        ["truncated", "Blocked", "content-filter", undefined],
      ],
    )
    replies.push({ text: "", finishReason: "content-filter" })
    const blocked = yield* Effect.exit(send(S, "c"))
    assert.ok(Exit.isFailure(blocked))
    assert.equal(node(S, 2).status, "failed")
    const exit = yield* Effect.exit(run(S, { kind: "retry", node: NodeId.make(2) }))
    assert.ok(Exit.isFailure(exit))
    const failed = node(S, 2)
    assert.deepEqual([failed.status, failed.fault?.status], ["failed", 400])
    assert.match(failed.fault?.body ?? "", /prompt is too long/)
    assert.equal(store.calls.at(-1)?.msgs.at(-1)?.content, "c")
    assert.equal(failed.stats?.steps, 1)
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
    const store = seeded({ effort: "high", sampling: { temperature: 0.5 } })
    const S = makeChatSession({ store, models: models({ [key(MAIN)]: main.model }) })
    const conflict = yield* Effect.flip(send(S, "Hi."))
    assert.equal(conflict._tag, "tavern/ProtocolConflict")
    S.patchSettings({ sampling: null, hat: HatId.make("gone") })
    const hatless = yield* Effect.flip(send(S, "Hi."))
    assert.match(hatless.message, /no hat gone/)
    const none = makeChatSession({ models: models({}) })
    const unresolved = yield* Effect.exit(send(none, "Hi."))
    assert.ok(Exit.isFailure(unresolved))
    assert.deepEqual([S.log.nodes.size, none.log.nodes.size, main.asked.length, store.read()], [0, 0, 0, undefined])
    assert.deepEqual(none.inherited(), { model: null })
  }),
)

it.effect("a chosen hat wears its slots in Playground and stays inactive in Agent", () =>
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
      store: seeded({ hat: hat.id, systemPrompt: "SYS" }),
      models: models({ [key(MAIN)]: main.model }),
      hat: (id) => (id === hat.id ? hat : undefined),
    })
    yield* send(S, "LINE")
    assert.deepEqual(main.asked[0].prompt.map(fakeText), ["LEAD", "SYS", "HEAD", "TURN", "LINE", "TAIL"])
    assert.equal(node(S, 0).run?.hat, hat.id)
    const tooled = makeChatSession({
      store: createChatStore({ log: { nodes: [], head: null }, bodies: {}, settings: { hat: hat.id, mode: "agent" } }),
      models: models({ [key(MAIN)]: main.model }),
      hat: () => ({ ...hat, deliver: "tool" }),
      catalog: { ops: catalog, ports: {} },
    })
    yield* send(tooled, "Hi.")
    assert.equal(node(tooled, 0).run?.hat, undefined)
    assert.equal(tooled.settings.hat, undefined)
    assert.ok(node(tooled, 0).run?.activeTools?.includes("docs_read"))
    assert.doesNotMatch(JSON.stringify(main.asked[1].prompt), /LEAD|TAIL/)
    // what an Agent turn's calls did stands: its record is neither written over by hand nor dropped
    const refused = yield* Effect.forEach(
      [
        { kind: "supply", node: NodeId.make(0), text: "Mine." },
        { kind: "drop", node: NodeId.make(0) },
      ] as const,
      (command) => Effect.flip(run(tooled, command)),
    )
    for (const e of refused) assert.match(String((e as { message?: string }).message), /Agent conversation/)
    assert.deepEqual([...tooled.log.nodes.keys()], [NodeId.make(0)])
  }),
)

it.effect(
  "a run a process left pending is failed when the conversation opens; supply, checkout and drop write at once",
  () =>
    Effect.gen(function* () {
      const pending: ChatTurn = {
        id: NodeId.make(0),
        parent: null,
        input: { text: "hi" },
        status: "pending",
        steps: [],
      }
      const store = createChatStore({
        log: { nodes: [pending], head: NodeId.make(0), next: NodeId.make(1) },
        bodies: {},
      })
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
      let resolutions = 0
      const S = makeChatSession({
        models: {
          resolve: () => {
            resolutions++
            return { pair: MAIN, model: main.model }
          },
        },
      })
      const command = S.command({ kind: "send", input: { text: "Hi." } })
      const written = S.adapter.written(command)
      assert.equal(written(), false)
      const seen: boolean[] = []
      yield* Stream.runForEach(S.adapter.run(command, signalled().signal), (e) =>
        Effect.sync(() => {
          if (e.kind === "change") seen.push(written())
        }),
      )
      assert.equal(resolutions, 1)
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
