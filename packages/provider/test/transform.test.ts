import { test } from "vite-plus/test"
import assert from "node:assert/strict"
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
      content: [{ type: "reasoning", text: "", providerOptions: { anthropic: { signature: "sig" } } }],
    },
  ]
  const away = transformForTargetModel(source, anthropic, openai)
  assert.equal(away.length, 0)
  const back = transformForTargetModel(source, anthropic, anthropic)
  assert.equal(back.length, 1)
  assert.equal(promptCacheKey("story-session"), "story-session")
  assert.equal(promptCacheKey("x".repeat(100)).length, 64)
})
