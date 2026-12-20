// A conversation's tools end to end on the store held in memory (support/chat-tools.ts; the server runs the same on
// SQLite), and the incident's operations, offered only on a chat the host bound to one, reading what it froze.
import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import type { ChatIncidentGrant } from "../src/chat.ts"
import type { ChatQuestion } from "../src/chat-protocol.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import { chatOps } from "../src/chat-tools.ts"
import { catalog } from "../src/catalog/registry.ts"
import { ModelId, NodeId, ProviderId, StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeRunSignal } from "../src/run-signal.ts"
import { chatToolScenarios } from "../support/chat-tools.ts"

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

it.effect("the incident's operations are a bound chat's alone, and read what the grant froze", () =>
  Effect.gen(function* () {
    const settings = { enabledToolGroups: ["diagnostics" as const] }
    assert.deepEqual(chatOps({ ops: catalog, ports: {} }, settings, undefined), [])
    assert.deepEqual(
      chatOps({ ops: catalog, ports: {} }, settings, grant).map((op) => op.name),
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
      S.perform({ kind: "send", input: { text: "Why did it fail?" } }, makeRunSignal<ChatQuestion, boolean>().signal),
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
