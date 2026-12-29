// The gate the full-chain tests hold every request to (wire-contract.ts), shown to close: one lawful conversation in each
// vendor's shape passes, and the same one broken in one place is refused for that.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { violations } from "./wire-contract.ts"

const CACHE = { type: "ephemeral" }
const lawful = {
  anthropic: {
    thinking: { type: "adaptive" },
    system: [{ type: "text", text: "S", cache_control: CACHE }],
    tools: [{ name: "look", input_schema: { properties: { signature: {}, origin: {} } }, cache_control: CACHE }],
    messages: [
      { role: "user", content: "看" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "想", signature: "sig" },
          { type: "tool_use", id: "a", name: "look", input: { cache_control: 1 } },
          { type: "tool_use", id: "b", name: "look", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "1", cache_control: CACHE },
          { type: "tool_result", tool_use_id: "b", content: "2", cache_control: CACHE },
          { type: "text", text: "再看" },
        ],
      },
    ],
  },
  "openai-compatible": {
    prompt_cache_key: "s-1",
    messages: [
      { role: "system", content: "S" },
      { role: "user", content: "看" },
      {
        role: "assistant",
        content: "好",
        reasoning_content: "想",
        tool_calls: [{ id: "a", function: { name: "look" } }],
      },
      { role: "tool", tool_call_id: "a", content: "1" },
      { role: "assistant", content: "灯亮着" },
      { role: "user", content: "再看" },
      { role: "assistant", content: "还亮着" },
    ],
  },
  gemini: {
    contents: [
      { role: "user", parts: [{ text: "看" }] },
      { role: "model", parts: [{ functionCall: { id: "a", name: "look", args: {} }, thoughtSignature: "g" }] },
      { role: "user", parts: [{ functionResponse: { id: "a", name: "look", response: {} } }, { text: "再看" }] },
    ],
  },
} satisfies Record<Format, object>

/** A condition that holds another: `not` is required, so a value of it never ends. */
const LOOP = {
  type: "object",
  properties: { when: { $ref: "#/$defs/Cond" } },
  $defs: {
    Cond: { anyOf: [{ type: "object", properties: { not: { $ref: "#/$defs/Cond" } }, required: ["not"] }] },
  },
}
const tool = (declared: object) => [{ functionDeclarations: [{ name: "look", ...declared }] }]

/** Each broken body: where the lawful one is changed, to what, and what is said of it. */
const broken: readonly [Format, string, unknown, RegExp][] = [
  ["anthropic", "messages.2.content.2.cache_control", CACHE, /5 cache_control breakpoints/],
  ["anthropic", "messages.1.role", "system", /has role system/],
  ["anthropic", "messages.1.role", "user", /are both user/],
  ["anthropic", "messages.2.content.0.tool_use_id", "c", /calls \[a b\] are answered by \[c b\]/],
  ["anthropic", "messages.2.content.0", { type: "text", text: "先说" }, /a tool_result stands after other content/],
  ["anthropic", "messages.1.content.2.id", "a", /id a is used twice/],
  ["anthropic", "messages.1.content.1.id", "call:relay.01|chunk", /does not match/],
  ["anthropic", "messages.1.content.0.signature", "", /thinking block with no signature/],
  ["anthropic", "messages.1.content.0.providerOptions", {}, /providerOptions does not belong/],
  ["anthropic", "messages.1.content.1.thoughtSignature", "g", /thoughtSignature does not belong/],
  ["anthropic", "prompt_cache_key", "s-1", /prompt_cache_key does not belong/],
  ["openai-compatible", "prompt_cache_key", undefined, /carries no prompt_cache_key/],
  ["openai-compatible", "promptCacheKey", "s-1", /promptCacheKey does not belong/],
  ["openai-compatible", "messages.2.signature", "sig", /signature does not belong/],
  ["openai-compatible", "messages.1.cache_control", CACHE, /cache_control does not belong/],
  ["openai-compatible", "messages.2.tool_calls.0.id", "x".repeat(41), /does not match/],
  ["openai-compatible", "messages.3.tool_call_id", "b", /calls \[a\] are answered by \[b\]/],
  ["openai-compatible", "messages.3", { role: "user", content: "插话" }, /calls \[a\] are answered by \[\]/],
  ["openai-compatible", "messages.5", { role: "assistant", content: "又说" }, /are both the assistant's/],
  ["gemini", "cache_control", { mode: "off" }, /turns Gemini's own cache off/],
  ["gemini", "contents.1.role", "user", /are both user/],
  ["gemini", "contents.2.parts.0.functionResponse.name", "other", /are answered by \[other#a\]/],
  ["gemini", "contents.1.parts.0.signature", "sig", /signature does not belong/],
  ["gemini", "tools", tool({ parametersJsonSchema: LOOP }), /tool look parametersJsonSchema: a ref loop of required/],
  ["gemini", "tools", tool({ parameters: LOOP }), /tool look parameters: a ref loop of required/],
  ["gemini", "generationConfig", { responseJsonSchema: LOOP }, /responseJsonSchema: a ref loop of required/],
  ["gemini", "generationConfig", { responseSchema: LOOP }, /responseSchema: a ref loop of required/],
  ["gemini", "generationConfig", { responseJsonSchema: { $ref: "#/$defs/None" } }, /None leads nowhere/],
]

const change = (body: object, path: string, value: unknown): object => {
  const copy = structuredClone(body)
  const keys = path.split(".")
  const last = keys.pop()!
  let at = copy as Record<string, unknown>
  for (const key of keys) at = at[key] as Record<string, unknown>
  at[last] = value
  return JSON.parse(JSON.stringify(copy)) as object
}

test("a lawful conversation passes in every vendor's shape, and each rule broken alone is named", () => {
  for (const [format, body] of Object.entries(lawful) as [Format, object][])
    assert.deepEqual(violations({ format, body, session: true }), [], format)
  for (const [format, path, value, said] of broken) {
    const found = violations({ format, body: change(lawful[format], path, value), session: true })
    assert.match(found.join("\n"), said, `${format} ${path}`)
  }
})
