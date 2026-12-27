import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { compatStrictSchema } from "../src/compat-schema.ts"
import { rawTokens, tokens } from "../src/tokens.ts"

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
