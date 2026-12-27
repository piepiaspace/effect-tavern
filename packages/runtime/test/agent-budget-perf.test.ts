import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { rawTokens, tokens } from "@effect-tavern/provider/src/tokens.ts"
import { inputGuard, messagesTokens } from "../src/agent-core/budget.ts"

test("messagesTokens and inputGuard are bit-exact with tokens(JSON.stringify(messages))", async () => {
  const cases: readonly (readonly Message[])[] = [
    [],
    [{ role: "user", content: "" }],
    [{ role: "user", content: "a" }],
    [{ role: "user", content: "ab" }],
    [{ role: "user", content: "abc" }],
    [{ role: "user", content: "abcd" }],
    [{ role: "user", content: "abcde" }],
    [{ role: "user", content: "拉毗的过去与现在，还有一段「引号」\n换行" }],
    [
      { role: "system", content: 'System instructions with CJK 中文 and JSON {"k": [1, 2, 3]}.' },
      { role: "user", content: "Tell me about \u{20000} and \u{1F600}." },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking..." },
          { type: "tool-call", toolCallId: "c1", toolName: "lore_search", input: { query: "星港", limit: 5 } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "lore_search",
            output: { type: "text", value: JSON.stringify({ hits: [{ id: "card:harbor", title: "星港" }] }) },
          },
        ],
      },
    ],
  ]

  const boundaryCases: Message[][] = []
  for (let len = 0; len <= 25; len++) {
    boundaryCases.push([
      { role: "user", content: "x".repeat(len) },
      { role: "assistant", content: "字".repeat(len % 7) },
    ])
  }

  for (const msgs of [...cases, ...boundaryCases]) {
    const expected = tokens(JSON.stringify(msgs))
    assert.equal(messagesTokens(msgs), expected)
    const exactOk = await inputGuard({ maxStepInputTokens: expected })
    assert.equal(exactOk(msgs, 0), undefined)
    if (expected > 0) {
      const oneBelow = await inputGuard({ maxStepInputTokens: expected - 1 })
      assert.equal(oneBelow(msgs, 0), "step_input_tokens")
    }
  }

  const boundary135: Message[] = [{ role: "user", content: "a".repeat(105) }]
  assert.equal(JSON.stringify(boundary135).length, 135)
  assert.equal(rawTokens(JSON.stringify(boundary135)), 40.5)
  assert.equal(tokens(JSON.stringify(boundary135)), 41)
  assert.equal(messagesTokens(boundary135), 41)
  const guard40 = await inputGuard({ maxStepInputTokens: 40 })
  assert.equal(guard40(boundary135, 0), "step_input_tokens")
  const guard41 = await inputGuard({ maxStepInputTokens: 41 })
  assert.equal(guard41(boundary135, 0), undefined)

  const withUndefined = [undefined as unknown as Message, { role: "user", content: "ok" } as Message]
  assert.equal(messagesTokens(withUndefined), tokens(JSON.stringify(withUndefined)))
})

test("inputGuard caches per-Message token count across repeated steps without re-serializing", async () => {
  let reads = 0
  const stableMsg = {
    role: "user" as const,
    get content() {
      reads++
      return "stable prefix message with 中文"
    },
  }
  const guard = await inputGuard({ maxStepInputTokens: 100_000 })
  assert.equal(guard([stableMsg], 0), undefined)
  assert.equal(reads, 1)
  assert.equal(guard([stableMsg, { role: "assistant", content: "reply" }], 10), undefined)
  assert.equal(reads, 1)
})
