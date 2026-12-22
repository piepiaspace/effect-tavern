import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { Message } from "../src/call.ts"
import { compatStrictSchema } from "../src/compat-schema.ts"
import { rawTokens, tokens } from "../src/tokens.ts"
import { inputGuard, messagesTokens } from "../src/tool-budget.ts"

test("rawTokens and tokens stay exact across ASCII, CJK, surrogate pairs, and .5 boundaries", () => {
  assert.equal(rawTokens(""), 0)
  assert.equal(tokens(""), 0)
  // 5 ASCII chars = 5 * 0.3 = 1.5 exact -> rounds to 2
  assert.equal(rawTokens("abcde"), 1.5)
  assert.equal(tokens("abcde"), 2)
  // 2 CJK chars = 2 * 1.25 = 2.5 exact -> rounds to 3
  assert.equal(rawTokens("汉字"), 2.5)
  assert.equal(tokens("汉字"), 3)
  // Surrogate pair (Extension B Han U+20000) counts as 1 CJK code point = 1.25
  assert.equal(rawTokens("\u{20000}"), 1.25)
  assert.equal(tokens("\u{20000}"), 1)
  // Non-CJK emoji surrogate pair counts as 1 non-CJK code point = 0.3
  assert.equal(rawTokens("\u{1F600}"), 0.3)
  assert.equal(tokens("\u{1F600}"), 0)
})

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

  // Sweep lengths 0..40 of single-char and CJK payloads to hit every mod-20 boundary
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
    // Verify inputGuard triggers at exact boundary: expected passes, expected - 1 triggers
    const exactOk = await inputGuard({ maxStepInputTokens: expected })
    assert.equal(exactOk(msgs, 0), undefined)
    if (expected > 0) {
      const oneBelow = await inputGuard({ maxStepInputTokens: expected - 1 })
      assert.equal(oneBelow(msgs, 0), "step_input_tokens")
    }
  }

  // 135 ASCII chars = exact 810/20 = 40.5 -> rounds up to 41 (superseding legacy float-sum drift of 40.4999... -> 40)
  const boundary135: Message[] = [{ role: "user", content: "a".repeat(105) }]
  assert.equal(JSON.stringify(boundary135).length, 135)
  assert.equal(rawTokens(JSON.stringify(boundary135)), 40.5)
  assert.equal(tokens(JSON.stringify(boundary135)), 41)
  assert.equal(messagesTokens(boundary135), 41)
  const guard40 = await inputGuard({ maxStepInputTokens: 40 })
  assert.equal(guard40(boundary135, 0), "step_input_tokens")
  const guard41 = await inputGuard({ maxStepInputTokens: 41 })
  assert.equal(guard41(boundary135, 0), undefined)

  // Runtime edge case: array containing undefined / toJSON() => undefined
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
  // Second step appends a new message; stableMsg must NOT be re-read or re-serialized
  assert.equal(guard([stableMsg, { role: "assistant", content: "reply" }], 10), undefined)
  assert.equal(reads, 1)
})

test("compatStrictSchema memoizes requireAllProperties per target", () => {
  let calls = 0
  const base = {
    "~standard": {
      validate: (v: unknown) => ({ value: v }),
      jsonSchema: {
        input: (_opts: { readonly target: string }) => {
          calls++
          return { type: "object", properties: { a: { type: "string" } } }
        },
      },
    },
  }
  const strict = compatStrictSchema(base)
  assert.equal(calls, 1) // initial draft-07 orig read
  const first = strict["~standard"].jsonSchema.input({ target: "draft-07" })
  const second = strict["~standard"].jsonSchema.input({ target: "draft-07" })
  assert.equal(first, second)
  assert.equal(calls, 1) // reused orig without calling base input again
  const d2020a = strict["~standard"].jsonSchema.input({ target: "draft-2020-12" })
  const d2020b = strict["~standard"].jsonSchema.input({ target: "draft-2020-12" })
  assert.equal(d2020a, d2020b)
  assert.equal(calls, 2)
})
