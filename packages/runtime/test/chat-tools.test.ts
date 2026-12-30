// A conversation's tools end to end on the store held in memory (support/chat-tools.ts; the server runs the same on
// SQLite), and the incident's operations, offered only on a chat the host bound to one, reading what it froze.
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import type { ChatIncidentGrant } from "../src/chat.ts"
import type { ChatAnswer, ChatQuestion } from "../src/chat-protocol.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import { chatOps } from "../src/chat-tools.ts"
import { chatAgentToolSurfaceFingerprint } from "../src/chat-agent-tools.ts"
import type { ForeignTool } from "../src/external-mcp.ts"
import { resolveAgents } from "../src/agents/index.ts"
import { catalog } from "../src/catalog/registry.ts"
import { ExternalMcpId, ModelId, NodeId, PackId, ProviderId, StoryId } from "../src/ids.ts"
import type { Layer } from "../src/layer.ts"
import * as Log from "../src/log.ts"
import { makeRunSignal } from "../src/run-signal.ts"
import { chatToolScenarios } from "../support/chat-tools.ts"

it("a suspended tool fingerprint changes with the offered external schema", () => {
  const tool: ForeignTool = {
    server: { id: ExternalMcpId.make("books"), name: "Books" },
    configRevision: "r1",
    tool: {
      name: "read",
      title: "Read a book",
      description: "Read by path.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    wire: "mcp__books__read",
    call: () => Effect.succeed({ value: {}, said: {}, media: [] }),
  }
  const changed: ForeignTool = {
    ...tool,
    tool: {
      ...tool.tool,
      inputSchema: { type: "object", properties: { path: { type: "integer" } }, required: ["path"] },
    },
  }
  const surface = chatAgentToolSurfaceFingerprint
  assert.equal(surface([], [tool], true), surface([], [tool], true))
  assert.notEqual(surface([], [tool], true), surface([], [changed], true))
  assert.notEqual(surface([], [tool], true), surface([], [tool], false), "the question tool is part of the surface")
})

chatToolScenarios("in memory", (settings) => {
  const store = createChatStore({ log: { nodes: [], head: null }, bodies: {}, settings })
  return { store, calls: () => store.calls }
})

const grant: ChatIncidentGrant = {
  conversationId: StoryId.make(7),
  nodeId: NodeId.make(3),
  boundAt: 1,
  frozenEvidence: {
    request: {
      phase: "narrate",
      wrap: false,
      messageCount: 2,
      roleCounts: { system: 1, user: 1 },
      totalChars: 40,
      messages: [
        { role: "system", chars: 20 },
        { role: "user", chars: 20 },
      ],
      toolNames: [],
    },
  },
}

it.effect("playground and agent sessions isolate their own instructions, packs and sampling", () =>
  Effect.gen(function* () {
    const pack: Layer = {
      id: PackId.make("voice"),
      name: "Voice",
      names: { narrator: "Iris" },
      entries: [
        { id: "frame", activation: "always", title: "A & B", text: "Narrated by {{narrator}}" },
        { id: "tail", activation: "always", at: "tail", text: "Keep {{narrator}} in scene." },
        { id: "ignored", activation: "always", enabled: false, text: "DISABLED" },
        { id: "lookup", activation: "on_demand", text: "LOOKUP" },
        { id: "player", activation: "always", access: { player: true, model: false }, text: "PRIVATE" },
      ],
    }
    const baseSettings = {
      pack: pack.id,
      systemPrompt: "PLAY",
      sampling: { stopSequences: ["END"], maxOutputTokens: 512 },
    }
    const author = resolveAgents({ "builtin:author": { works: { chat: { userAdditions: "AGENT", effort: "low" } } } })[
      "builtin:author"
    ]
    const asked: FakeCall[] = []
    const model = {
      ...fake((o) => {
        const n = asked.push(o)
        if (n === 2) return { text: "", toolCalls: [{ name: "diagnostics_incident", input: {}, id: "i" }] }
        return { text: "Answer " + n, reasoning: "Hidden " + n }
      }),
      reasoningBack: true,
      chatSampling: { temperature: 0.6, topP: 0.8 },
    }
    const makeSession = (settings: typeof baseSettings & { readonly mode?: "agent" }) =>
      makeChatSession({
        store: createChatStore({ log: { nodes: [], head: null }, bodies: {}, grant, settings }),
        models: { resolve: () => ({ pair: { provider: ProviderId.make("p"), model: ModelId.make("m") }, model }) },
        catalog: { ops: catalog, ports: {}, author: () => author },
        pack: (id) => (id === pack.id ? pack : undefined),
      })

    const P = makeSession(baseSettings)
    yield* Stream.runDrain(P.perform({ kind: "send", input: { text: "First" } }))
    const head = '<standing_context>\n<item title="A &amp; B">\nNarrated by Iris\n</item>\n</standing_context>'
    const tail = "<writing_tail>\n<item>\nKeep Iris in scene.\n</item>\n</writing_tail>"
    assert.deepEqual(asked[0].prompt.map(fakeText), [head, "PLAY", "First", tail])
    assert.equal(asked[0].tools?.length ?? 0, 0)
    assert.deepEqual(asked[0].stopSequences, ["END"])
    assert.deepEqual([asked[0].temperature, asked[0].topP], [0.6, 0.8])
    assert.equal(Log.get(P.log, NodeId.make(0)).run?.pack, pack.id)
    P.patchSettings({ pack: PackId.make("gone") })
    assert.match(
      (yield* Effect.flip(Stream.runDrain(P.perform({ kind: "send", input: { text: "Missing" } })))).message,
      /no pack gone/,
    )
    assert.equal(P.log.nodes.size, 1)

    const A = makeSession({ ...baseSettings, mode: "agent" })
    yield* Stream.runDrain(A.perform({ kind: "send", input: { text: "Second" } }))
    assert.match(fakeText(asked[1].prompt[0]), /AGENT/)
    assert.doesNotMatch(JSON.stringify(asked[1].prompt), /PLAY|Iris|Hidden/)
    assert.equal(asked[1].stopSequences, undefined)
    assert.deepEqual([asked[1].temperature, asked[1].topP], [undefined, undefined])
    assert.equal(asked[1].maxOutputTokens, undefined)
    const agent = Log.get(A.log, NodeId.make(0))
    assert.equal(agent.run?.mode, "agent")
    assert.equal(agent.run?.pack, undefined)
    assert.deepEqual([agent.run?.sampling, agent.run?.effort], [undefined, "low"])
    assert.equal(agent.run?.systemPromptPreview, "AGENT")
    assert.ok(agent.steps[0].parts.some((p) => p.type === "tool-call"))
  }),
)

it.effect("the incident's operations are a bound chat's alone, and read what the grant froze", () =>
  Effect.gen(function* () {
    const settings = { mode: "agent" as const }
    const available = { ops: catalog, ports: {} }
    assert.deepEqual(chatOps(available, {}, grant), [])
    const plain = chatOps(available, settings, undefined)
    assert.ok(
      !plain.some(
        (op) => (op.effects.spendsModel && op.name !== "config.testProvider") || op.name.startsWith("diagnostics."),
      ),
    )
    for (const name of [
      "config.read",
      "config.testProvider",
      "receipts.undo",
      "cards.validate",
      "code.run",
      "docs.read",
      "world.act",
    ])
      assert.ok(
        plain.some((op) => op.name === name),
        name,
      )
    assert.deepEqual(
      chatOps(available, settings, grant)
        .filter((op) => op.name.startsWith("diagnostics."))
        .map((op) => op.name),
      ["diagnostics.incident", "diagnostics.messages"],
    )
    const store = createChatStore({ log: { nodes: [], head: null }, bodies: {}, settings, grant })
    let n = 0
    const model = fake(() =>
      n++ === 0
        ? { text: "", toolCalls: [{ name: "diagnostics_incident", input: {}, id: "i" }] }
        : { text: "The narrate call sent two messages." },
    )
    const S = makeChatSession({
      store,
      models: { resolve: () => ({ pair: { provider: ProviderId.make("p"), model: ModelId.make("m") }, model }) },
      catalog: { ops: catalog, ports: {} },
    })
    yield* Stream.runDrain(
      S.perform(
        { kind: "send", input: { text: "Why did it fail?" } },
        makeRunSignal<ChatQuestion, ChatAnswer>().signal,
      ),
    )
    const [step] = Log.get(S.log, NodeId.make(0)).steps
    const read = step.parts[0]
    assert.ok(read.type === "tool-call" && read.call.output?.storage === "inline")
    assert.deepEqual(
      [read.call.status, (read.call.output.value as { messageCount: number }).messageCount],
      ["completed", 2],
    )
    assert.deepEqual(S.timeline().grant, grant)
  }),
)

it.effect("a prepared run forwards exchanges to its own stream and rejects a plan after a settings edit", () =>
  Effect.gen(function* () {
    const S = makeChatSession({
      models: {
        resolve: (_, observe?: OnExchange) => ({
          pair: { provider: ProviderId.make("p"), model: ModelId.make("m") },
          model: fake(() => {
            observe?.({ kind: "request", url: "https://example.invalid" }, "m")
            return { text: "OK" }
          }),
        }),
      },
    })
    const command = () => S.command({ kind: "send", input: { text: "Hi" } })
    const events = yield* Stream.runCollect(S.perform(command()))
    assert.ok(events.some((e) => e.kind === "exchange" && e.node === 0 && e.attempt === 1))
    const stale = command()
    S.patchSettings({ sampling: { temperature: 0, topP: 0.6 } })
    const error = yield* Effect.flip(Stream.runDrain(S.perform(stale)))
    assert.equal(error._tag, "tavern/StaleRevision")
    yield* Stream.runDrain(S.perform(command()))
    assert.deepEqual(Log.get(S.log, NodeId.make(1)).run?.sampling, { temperature: 0, topP: 0.6 })
  }),
)
