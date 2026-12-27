import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { tagMessageSource } from "../src/agent-core/provenance.ts"
import { traceChatMessages } from "../src/chat-calls.ts"
import type { MessageTrace } from "../src/trace.ts"

const baseMessages: Message[] = [
  { role: "system", content: "Instructions" },
  { role: "user", content: "Old turn" },
  { role: "assistant", content: "Old reply" },
  { role: "user", content: "Check the tavern" },
]

const baseTraces: MessageTrace[] = [
  {
    index: 0,
    zone: "head",
    subzone: "lead",
    role: "system",
    contentKind: "text",
    chars: 12,
    source: { kind: "runtime", label: "agentInstructions" },
    spans: [],
  },
  {
    index: 1,
    zone: "history",
    subzone: "input",
    role: "user",
    contentKind: "text",
    chars: 8,
    source: { kind: "story", label: "turn.input" },
    spans: [],
  },
  {
    index: 2,
    zone: "history",
    subzone: "history",
    role: "assistant",
    contentKind: "text",
    chars: 9,
    source: { kind: "story", label: "turn.reply" },
    spans: [],
  },
  {
    index: 3,
    zone: "input",
    subzone: "input",
    role: "user",
    contentKind: "text",
    chars: 16,
    source: { kind: "runtime", label: "input" },
    spans: [],
  },
]

test("traceChatMessages marks in-turn agent steps as turn (not history) and names tool results", () => {
  const steer = tagMessageSource({ role: "user", content: "Skip drafts" } satisfies Message, {
    kind: "runtime",
    path: "agent.steer",
    label: "Steer",
  })
  const messages: Message[] = [
    ...baseMessages,
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking now." },
        { type: "tool-call", toolCallId: "c1", toolName: "config_read", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "config_read", output: { type: "text", value: "{}" } },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c2", toolName: "cards_list", output: { type: "text", value: "{}" } },
        { type: "tool-result", toolCallId: "c3", toolName: "catalog_search", output: { type: "text", value: "{}" } },
      ],
    },
    steer,
  ]

  const traced = traceChatMessages(baseMessages, baseTraces, messages)
  assert.equal(traced.length, messages.length)

  // Past turns stay in history; in-turn assistant and tool results belong to turn.
  assert.equal(traced[1].zone, "history")
  assert.equal(traced[2].zone, "history")
  assert.equal(traced[3].zone, "input")

  assert.equal(traced[4].zone, "turn")
  assert.equal(traced[4].subzone, "turn")
  assert.equal(traced[4].source?.label, "Assistant step")

  assert.equal(traced[5].zone, "turn")
  assert.equal(traced[5].subzone, "context")
  assert.equal(traced[5].source?.label, "config_read")

  assert.equal(traced[6].zone, "turn")
  assert.equal(traced[6].subzone, "context")
  assert.equal(traced[6].source?.label, "cards_list, catalog_search")

  assert.equal(traced[7].zone, "turn")
  assert.equal(traced[7].source?.path, "agent.steer")
})
