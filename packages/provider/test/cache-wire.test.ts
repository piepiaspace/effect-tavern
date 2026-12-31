import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { sharedWirePrefix, wireFingerprint, withoutCacheControl } from "../src/cache-wire.ts"
import { uncompileCache } from "../src/cache.ts"
import type { Message } from "../src/call.ts"

const MESSAGE_SOURCE = Symbol.for("tavern/messageSource")

test("withoutCacheControl returns non-object inputs and messages without cacheControl by reference", () => {
  assert.equal(withoutCacheControl(null), null)
  assert.equal(withoutCacheControl(undefined), undefined)
  assert.equal(withoutCacheControl("hello"), "hello")
  assert.equal(withoutCacheControl(42), 42)
  const arr = [1, 2, 3]
  assert.equal(withoutCacheControl(arr), arr)

  const plain = { role: "user", content: "hi" }
  assert.equal(withoutCacheControl(plain), plain)

  const nonObjOptions = { role: "user", content: "hi", providerOptions: null }
  assert.equal(withoutCacheControl(nonObjOptions), nonObjOptions)

  const nonObjAnthropic = { role: "user", content: "hi", providerOptions: { anthropic: ["bad"] } }
  assert.equal(withoutCacheControl(nonObjAnthropic), nonObjAnthropic)

  const withoutMark = { role: "user", content: "hi", providerOptions: { anthropic: { signature: "sig" } } }
  assert.equal(withoutCacheControl(withoutMark), withoutMark)
})

test("withoutCacheControl omits empty providerOptions and preserves sibling keys", () => {
  const onlyCache = {
    role: "user",
    content: "hi",
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
  }
  const strippedOnly = withoutCacheControl(onlyCache) as Record<string, unknown>
  assert.notEqual(strippedOnly, onlyCache)
  assert.equal("providerOptions" in strippedOnly, false)
  assert.deepEqual(strippedOnly, { role: "user", content: "hi" })

  const withAnthropicSibling = {
    role: "assistant",
    content: "hello",
    providerOptions: {
      anthropic: { cacheControl: { type: "ephemeral" }, signature: "sig-1" },
    },
  }
  assert.deepEqual(withoutCacheControl(withAnthropicSibling), {
    role: "assistant",
    content: "hello",
    providerOptions: { anthropic: { signature: "sig-1" } },
  })

  const withProviderSibling = {
    role: "user",
    content: "hello",
    providerOptions: {
      anthropic: { cacheControl: { type: "ephemeral" } },
      openai: { reasoningEffort: "low" },
    },
  }
  const strippedSibling = withoutCacheControl(withProviderSibling) as {
    providerOptions?: Record<string, unknown>
  }
  assert.deepEqual(strippedSibling, {
    role: "user",
    content: "hello",
    providerOptions: { openai: { reasoningEffort: "low" } },
  })
  assert.equal("anthropic" in (strippedSibling.providerOptions ?? {}), false)
})

test("uncompileCache strips cacheControl while preserving non-enumerable MESSAGE_SOURCE", () => {
  const sourceA = { kind: "runtime", path: "a" }
  const sourceB = { kind: "runtime", path: "b" }
  const marked: Message = {
    role: "user",
    content: "marked",
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  }
  const unmarked: Message = { role: "user", content: "unmarked" }
  Object.defineProperty(marked, MESSAGE_SOURCE, { value: sourceA, enumerable: false, configurable: true })
  Object.defineProperty(unmarked, MESSAGE_SOURCE, { value: sourceB, enumerable: false, configurable: true })

  const [outMarked, outUnmarked] = uncompileCache([marked, unmarked])
  assert.equal("providerOptions" in outMarked, false)
  assert.deepEqual(outMarked, { role: "user", content: "marked" })
  assert.equal((outMarked as unknown as Record<symbol, unknown>)[MESSAGE_SOURCE], sourceA)
  assert.equal(outUnmarked, unmarked)
  assert.equal((outUnmarked as unknown as Record<symbol, unknown>)[MESSAGE_SOURCE], sourceB)
})

test("wireFingerprint ignores cacheControl and handles undefined safely", () => {
  assert.equal(wireFingerprint(undefined), "")
  const plain = { role: "system", content: "Rules" }
  const cached = {
    role: "system",
    content: "Rules",
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
  }
  assert.equal(wireFingerprint(plain), wireFingerprint(cached))
})

test("sharedWirePrefix ignores rolling cacheControl and detects drift or shrinkage", () => {
  const step1 = [
    {
      role: "system",
      content: "Rules",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
    },
    { role: "user", content: "Hello" },
  ]
  const step2Rolling = [
    { role: "system", content: "Rules" },
    {
      role: "user",
      content: "Hello",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
    { role: "assistant", content: "Hi" },
  ]
  assert.equal(sharedWirePrefix(step1, step2Rolling), 2)
  assert.equal(sharedWirePrefix([], step2Rolling), 0)
  assert.equal(sharedWirePrefix(step1, []), 0)
  assert.equal(sharedWirePrefix(step1, [{ role: "system", content: "Rules" }]), 1)
  assert.equal(
    sharedWirePrefix(step1, [
      { role: "system", content: "Changed" },
      { role: "user", content: "Hello" },
    ]),
    0,
  )
})
