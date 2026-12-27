import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Schema } from "effect"
import { transformForTargetModel, promptCacheKey } from "../src/transform.ts"
import { wire } from "../src/messages.ts"
import type { Message } from "../src/call.ts"

const anthropic = { format: "anthropic" as const, model: "claude-a" }
const gemini = { format: "gemini" as const, model: "gemini-b" }
const openai = { format: "openai-compatible" as const, model: "gpt-c" }

test("cross-model projection drops reasoning and signatures, and rewrites call and result ids together", () => {
  const history: Message[] = [
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "private thought", providerOptions: { anthropic: { signature: "sig" } } },
        { type: "text", text: "hello", providerOptions: { anthropic: { textSignature: "text-sig" } } },
        {
          type: "tool-call",
          toolCallId: "call|item:with invalid chars and a deliberately long identifier",
          toolName: "read",
          input: {},
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call|item:with invalid chars and a deliberately long identifier",
          toolName: "read",
          output: { type: "text", value: "ok" },
        },
      ],
    },
  ]
  const projected = transformForTargetModel(history, anthropic, gemini)
  const assistant = projected[0]
  assert.equal(assistant?.role, "assistant")
  if (assistant?.role !== "assistant" || typeof assistant.content === "string") return
  assert.deepEqual(
    assistant.content.map((part) => part.type),
    ["text", "tool-call"],
  )
  const call = assistant.content.find((part) => part.type === "tool-call")
  assert.ok(call?.type === "tool-call")
  assert.ok(call.toolCallId.length <= 64)
  assert.match(call.toolCallId, /^[a-zA-Z0-9_-]+$/)
  const result = projected[1]
  assert.equal(result?.role, "tool")
  if (result?.role !== "tool" || typeof result.content === "string") return
  const returned = result.content[0]
  assert.equal(returned?.type, "tool-result")
  if (returned?.type === "tool-result") assert.equal(returned.toolCallId, call.toolCallId)
  const sent = wire("gemini", projected)
  assert.equal(sent[0]?.providerOptions?.tavern, undefined)
})

test("an assistant message keeps its source signature when projecting away and back", () => {
  const source: Message[] = [
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "sig" } } },
        { type: "text", text: "answer" },
      ],
    },
  ]
  const away = transformForTargetModel(source, anthropic, openai)
  assert.equal(away.length, 1)
  const back = transformForTargetModel(away, openai, anthropic)
  assert.equal(back.length, 1)
  const assistant = back[0]
  assert.equal(assistant?.role, "assistant")
  if (assistant?.role === "assistant" && typeof assistant.content !== "string")
    assert.deepEqual(assistant.content[0], {
      type: "reasoning",
      text: "",
      providerOptions: { anthropic: { signature: "sig" } },
    })
  assert.equal(promptCacheKey("story-session"), "story-session")
  assert.equal(promptCacheKey("x".repeat(100)).length, 64)
})

it.prop("tool-call and tool-result ids stay paired on every target wire", { id: Schema.String }, ({ id }) => {
  const callId = `${id}|item`
  const projected = transformForTargetModel(
    [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: callId, toolName: "read", input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: callId, toolName: "read", output: { type: "text", value: "ok" } }],
      },
    ],
    openai,
    anthropic,
  )
  const assistant = projected[0]
  const result = projected[1]
  assert.equal(assistant?.role, "assistant")
  assert.equal(result?.role, "tool")
  if (assistant?.role !== "assistant" || typeof assistant.content === "string" || result?.role !== "tool") return
  const call = assistant.content[0]
  const toolResult = result.content[0]
  assert.equal(call?.type, "tool-call")
  assert.equal(toolResult?.type, "tool-result")
  if (call?.type === "tool-call" && toolResult?.type === "tool-result") {
    assert.equal(call.toolCallId, toolResult.toolCallId)
    assert.ok(call.toolCallId.length <= 64)
    assert.match(call.toolCallId, /^[a-zA-Z0-9_-]+$/)
  }
})

test("safeId avoids punctuation collisions and sanitizes invalid chars on openai-compatible too", () => {
  const pair = (id: string): Message[] => [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "read", input: {} }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: "ok" } }],
    },
  ]
  for (const target of [anthropic, gemini, openai]) {
    const a = transformForTargetModel(pair("call:1"), openai, target)
    const b = transformForTargetModel(pair("call.1"), openai, target)
    const idA =
      a[0]?.role === "assistant" && Array.isArray(a[0].content) && a[0].content[0]?.type === "tool-call"
        ? a[0].content[0].toolCallId
        : ""
    const idB =
      b[0]?.role === "assistant" && Array.isArray(b[0].content) && b[0].content[0]?.type === "tool-call"
        ? b[0].content[0].toolCallId
        : ""
    assert.notEqual(idA, idB)
    assert.match(idA, /^[a-zA-Z0-9_-]+$/)
    assert.match(idB, /^[a-zA-Z0-9_-]+$/)
  }
})

test("cross-model projection reports omitted reasoning blocks via callback", () => {
  const omitted: unknown[] = []
  const history: Message[] = [
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "secret", providerOptions: { anthropic: { signature: "sig" } } },
        { type: "text", text: "visible" },
      ],
    },
  ]
  transformForTargetModel(history, anthropic, gemini, (item) => omitted.push(item))
  assert.equal(omitted.length, 1)
})
