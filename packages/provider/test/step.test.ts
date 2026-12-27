import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Effect, Schema } from "effect"
import { fake } from "../src/fake.ts"
import { CallCadenceRef, zoned } from "../src/cache.ts"
import { streamStep } from "../src/tool-step.ts"
import { loopTool } from "../src/tools.ts"

const message = [{ role: "user", content: "Read this" }] as const

test("streamStep compiles tool declarations and yields one response without executing tools", async () => {
  const model = fake(() => ({ text: "done", toolCalls: [{ name: "read", input: { key: "x" }, id: "tool-1" }] }))
  const result = await Effect.runPromise(
    streamStep(
      {
        model,
        step: 0,
        messages: [...message],
        tools: {
          read: loopTool(Schema.Struct({ key: Schema.String }), "Read a value", () =>
            Effect.succeed({ ok: true, value: 1 }),
          ),
        },
        call: {},
      },
      () => {},
      new AbortController().signal,
    ),
  )
  assert.ok(result.toolCalls.some((call) => call.toolName === "read"))
  assert.equal(result.toolCalls[0]?.toolName, "read")
  assert.equal(result.text, "done")
})

test("the first-chunk clock stops a request whose provider never starts streaming", async () => {
  const model = fake(() => ({ text: "late", delay: 40 }))
  const result = await Effect.runPromiseExit(
    streamStep(
      { model, step: 0, messages: [...message], tools: {}, call: {}, timeout: { firstChunkMs: 5 } },
      () => {},
      new AbortController().signal,
    ),
  )
  assert.equal(result._tag, "Failure")
  if (result._tag === "Failure") assert.match(String(result.cause), /first chunk timeout/)
})

test("an OpenAI-compatible step carries its session prompt-cache key by its name on the wire", async () => {
  let key: unknown
  const model = fake((request) => {
    key = request.providerOptions?.compat?.prompt_cache_key
    return { text: "ok" }
  })
  await Effect.runPromise(
    streamStep(
      { model, step: 0, messages: [...message], tools: {}, call: {}, sessionId: "chat-session-42" },
      () => {},
      new AbortController().signal,
    ),
  )
  assert.equal(key, "chat-session-42")
})

test("an Anthropic cache-control 400 retries once without breakpoints and remembers the fallback", async () => {
  let requests = 0
  let markedRequests = 0
  const model = fake(
    (request) => {
      requests++
      if (request.prompt.some((message) => message.providerOptions?.anthropic?.cacheControl)) markedRequests++
      if (requests === 1)
        throw Object.assign(new Error("unsupported cache_control"), { name: "AI_APICallError", statusCode: 400 })
      return { text: "ok" }
    },
    { format: "anthropic" },
  )
  const request = {
    model,
    step: 0,
    messages: [zoned({ role: "user" as const, content: "Read this" }, "static")],
    tools: {},
    call: {},
  }
  const run = () =>
    Effect.runPromise(
      streamStep(request, () => {}, new AbortController().signal).pipe(Effect.provideService(CallCadenceRef, "burst")),
    )
  const first = await run()
  assert.equal(first.text, "ok")
  const before = requests
  const second = await run()
  assert.equal(second.text, "ok")
  assert.equal(requests - before, 1)
  assert.equal(markedRequests, 1)
})

test("streamStep makes one attempt on a 503 unless maxRetries is explicitly asked for", async () => {
  let attempts = 0
  const model = fake(() => {
    attempts++
    throw Object.assign(new Error("overloaded"), { name: "AI_APICallError", statusCode: 503, isRetryable: true })
  })
  const result = await Effect.runPromiseExit(
    streamStep({ model, step: 0, messages: [...message], tools: {}, call: {} }, () => {}, new AbortController().signal),
  )
  assert.equal(result._tag, "Failure")
  assert.equal(attempts, 1)
})
