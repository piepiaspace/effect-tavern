// The compile matrix (cache.ts `compileCache`): zone marks × cadence × the connection's setting × a hat's wrap, per
// vendor. A narrate-shaped prompt: the head closes `static`, the fold and the transcript each close `prefix`, the input
// is volatile.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { compileCache, zoned, type CacheMode, type CallCadence } from "../src/cache.ts"
import type { Message } from "../src/call.ts"
import { wire } from "../src/messages.ts"
import type { Format } from "../src/url.ts"

const prompt: Message[] = [
  { role: "system", content: "standing" },
  zoned({ role: "system", content: "fiction" }, "static"),
  zoned({ role: "system", content: "<story_summary>" }, "prefix"),
  { role: "user", content: "earlier line" },
  zoned({ role: "assistant", content: "earlier prose" }, "prefix"),
  { role: "user", content: "this turn" },
]

// [setting, cadence, wrapped] → Anthropic's breakpoints at messages 1 (head), 2 (fold), 4 (transcript), "" for none; off
const rows: [CacheMode | undefined, CallCadence, boolean, string, boolean][] = [
  [undefined, "oneshot", false, "", true],
  [undefined, "burst", false, "1:5m 2:5m 4:5m", false],
  [undefined, "session", false, "1:5m 2:5m 4:5m", false],
  ["5m", "oneshot", false, "", true],
  ["5m", "burst", false, "1:5m 2:5m 4:5m", false],
  ["5m", "session", false, "1:5m 2:5m 4:5m", false],
  ["1h", "oneshot", false, "", true],
  ["1h", "burst", false, "1:5m 2:5m 4:5m", false],
  ["1h", "session", false, "1:1h 2:5m 4:5m", false],
  ["off", "oneshot", false, "", true],
  ["off", "burst", false, "", true],
  ["off", "session", false, "", true],
  [undefined, "session", true, "", true],
  ["1h", "session", true, "", true],
  ["1h", "burst", true, "", true],
]

test("compileCache: every setting × cadence × wrap, per vendor", () => {
  for (const [setting, cadence, wrapped, anthropic, off] of rows)
    for (const format of ["anthropic", "gemini", "openai-compatible"] as Format[]) {
      const label = `${format} ${setting ?? "unset"} ${cadence}${wrapped ? " wrapped" : ""}`
      const out = compileCache({ format, setting, cadence, wrapped }, prompt)
      const expected = format === "anthropic" ? anthropic : ""
      assert.equal([...out.breakpoints].map(([i, ttl]) => `${i}:${ttl}`).join(" "), expected, label)
      assert.equal(out.off, off, label)
      // the marks never leave; a breakpoint is the only thing added, on Anthropic alone
      assert.equal(out.messages.length, prompt.length, label)
      out.messages.forEach((m, i) => {
        assert.equal("zone" in m, false, label)
        const ttl = out.breakpoints.get(i)
        assert.deepEqual(
          m.providerOptions,
          ttl === undefined
            ? undefined
            : { anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } } },
          label,
        )
      })
    }
})

test("compileCache: no format sends nothing, so it marks nothing for a vendor", () => {
  const out = compileCache({ cadence: "session", setting: "1h" }, prompt)
  assert.equal(out.breakpoints.size, 0)
  assert.equal(out.off, false)
  assert.ok(out.messages.every((m) => !("zone" in m) && m.providerOptions === undefined))
})

test("compileCache: a mark on a message Anthropic's wire leaves out stands on the message before it", () => {
  const out = compileCache({ format: "anthropic", cadence: "session" }, [
    { role: "system", content: "head" },
    { role: "user", content: "hi" },
    zoned({ role: "assistant", content: [{ type: "reasoning", text: "unsigned" }] }, "prefix"),
    { role: "user", content: "go" },
  ])
  assert.deepEqual([...out.breakpoints.keys()], [1])
  const sent = wire("anthropic", out.messages)
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[1].providerOptions, { anthropic: { cacheControl: { type: "ephemeral" } } })
})

test("compileCache: a mark on a message that ends in a thinking block stands on the message before it", () => {
  // Anthropic takes no cache_control on a thinking block, and @ai-sdk/anthropic drops one there into a warning
  const out = compileCache({ format: "anthropic", cadence: "session" }, [
    { role: "system", content: "head" },
    { role: "user", content: "hi" },
    zoned(
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "signed", providerOptions: { anthropic: { signature: "s" } } }],
      },
      "prefix",
    ),
    { role: "user", content: "go" },
  ])
  assert.deepEqual([...out.breakpoints.keys()], [1])
  assert.equal(wire("anthropic", out.messages).length, 4)
})

test("compileCache: past Anthropic's 4 breakpoints, the head and the last three stay", () => {
  const marked = Array.from({ length: 7 }, (_, i) =>
    zoned<Message>({ role: i % 2 ? "assistant" : "user", content: `m${i}` }, i === 0 ? "static" : "prefix"),
  )
  const out = compileCache({ format: "anthropic", cadence: "burst" }, [...marked, { role: "user", content: "now" }])
  assert.deepEqual([...out.breakpoints.keys()], [0, 4, 5, 6])
  assert.equal(out.messages.filter((m) => m.providerOptions?.anthropic?.cacheControl).length, 4)
})
