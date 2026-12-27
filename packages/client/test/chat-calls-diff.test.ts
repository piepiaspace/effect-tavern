import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { MessageTrace } from "@effect-tavern/runtime/src/trace.ts"
import { splitStepPrefix } from "../src/chat-calls-diff.ts"
import { breakpointChars } from "../src/prompt-tree-state.ts"

test("splitStepPrefix keeps step 1 whole and isolates added messages on later steps", () => {
  const step1: Message[] = [
    { role: "system", content: "Instructions" },
    { role: "user", content: "Hello" },
  ]
  const step2: Message[] = [
    ...step1,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "config_read", input: {} }] },
    {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "config_read", output: { type: "text", value: "{}" } },
      ],
    },
  ]

  assert.deepEqual(splitStepPrefix(undefined, step1), {
    shared: 0,
    prevCount: 0,
    diverged: false,
    sharedChars: 0,
    deltaCount: 2,
  })
  assert.deepEqual(splitStepPrefix(step1, step2), {
    shared: 2,
    prevCount: 2,
    diverged: false,
    sharedChars: "Instructions".length + "Hello".length,
    deltaCount: 2,
  })
})

test("splitStepPrefix ignores Anthropic rolling cacheControl but flags genuine content drift or shrinkage", () => {
  const step1: Message[] = [
    {
      role: "system",
      content: "Instructions",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
    },
    { role: "user", content: "Hello" },
  ]
  const step2Rolling: Message[] = [
    { role: "system", content: "Instructions" },
    {
      role: "user",
      content: "Hello",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
    { role: "assistant", content: "Done." },
  ]
  assert.equal(splitStepPrefix(step1, step2Rolling).diverged, false)
  assert.equal(splitStepPrefix(step1, step2Rolling).shared, 2)

  const step2Changed: Message[] = [
    { role: "system", content: "Instructions" },
    { role: "user", content: "Edited" },
    { role: "assistant", content: "Done." },
  ]
  assert.deepEqual(splitStepPrefix(step1, step2Changed), {
    shared: 1,
    prevCount: 2,
    diverged: true,
    sharedChars: "Instructions".length,
    deltaCount: 2,
  })

  const step2Shortened: Message[] = [{ role: "system", content: "Instructions" }]
  assert.deepEqual(splitStepPrefix(step1, step2Shortened), {
    shared: 1,
    prevCount: 2,
    diverged: true,
    sharedChars: "Instructions".length,
    deltaCount: 0,
  })
})

test("breakpointChars reads messages by trace.index when given a sliced delta trace", () => {
  const messages: Message[] = [
    { role: "system", content: "1234567890" },
    { role: "user", content: "12345" },
    { role: "assistant", content: "123" },
    { role: "user", content: "1234" },
  ]
  const deltaTraces: MessageTrace[] = [
    { index: 2, zone: "turn", subzone: "turn", role: "assistant", contentKind: "text", chars: 3, spans: [] },
    {
      index: 3,
      zone: "turn",
      subzone: "turn",
      role: "user",
      contentKind: "text",
      chars: 4,
      spans: [],
      breakpoint: { zone: "history", ttl: "5m" },
    },
  ]
  assert.equal(breakpointChars(deltaTraces, messages).get(3), 7)
})
