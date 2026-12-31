import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import { object, stream, text } from "../src/call.ts"
import { bind, type Fetch } from "../src/connection.ts"
import { compileNativeDecision } from "../src/decide.ts"
import { readFault, mask, type FaultReason } from "../src/fault.ts"
import { ModelId, SecretId } from "../src/ids.ts"
import { ConnectionError } from "../src/providers.ts"
import { observe as observer, type Exchange, type OnExchange } from "../src/exchange.ts"
import type { Format } from "../src/url.ts"

// the SDK's default stream error logger and its compatibility warnings are not this test's output
console.error = () => {}
;(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false

const MODEL: Record<Format, string> = {
  anthropic: "claude-haiku-5-5",
  "openai-compatible": "gpt-5",
  gemini: "gemini-2.5-flash",
}
const HOST: Record<Format, string> = {
  anthropic: "https://api.anthropic.com",
  "openai-compatible": "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
}
type Kind = "text" | "stream" | "object"
/** What the call fails with: the squashed failure of one call over `fetch`, as session.ts sees it. */
const failure = async (
  format: Format,
  fetch: Fetch,
  kind: Kind = "text",
  onExchange?: OnExchange,
): Promise<unknown> => {
  const m = bind(
    {
      id: "t",
      format,
      endpoint: { url: HOST[format], resolution: "format-default" },
      credential: { type: "api_key", key: "sk-test-0123456789abcdef" },
      model: MODEL[format],
    },
    { fetch, onExchange },
  )
  const msgs = [{ role: "user" as const, content: "Hi" }]
  const call: Effect.Effect<unknown, unknown> =
    kind === "text"
      ? text(m, msgs)
      : kind === "stream"
        ? Stream.runDrain(stream(m, msgs))
        : object(m, Schema.Struct({ ok: Schema.Boolean }), msgs)
  const exit = await Effect.runPromiseExit(call)
  assert.ok(Exit.isFailure(exit), `${format} ${kind}: the call should fail`)
  return Cause.squash(exit.cause)
}
/** A fetch answering every try with the same response. */
const answer =
  (status: number, body: unknown, headers: Record<string, string> = {}): Fetch =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": typeof body === "string" ? "text/html" : "application/json", ...headers },
    })
const body = JSON.stringify({ error: { code: "group_model_denied", message: "分组没有此模型权限".repeat(400) } })
test("an upstream refusal keeps its status, id, url and body in every format", async () => {
  for (const format of ["anthropic", "openai-compatible", "gemini"] as const) {
    const f = readFault(await failure(format, answer(403, body, { "x-request-id": "req-123" })))
    assert.equal(f.code, "upstream")
    assert.equal(f.status, 403)
    assert.equal(f.requestId, "req-123")
    assert.equal(f.body, body)
    assert.ok(f.url?.startsWith(HOST[format]), `${format}: expected url starting with ${HOST[format]}, got ${f.url}`)
  }
  const observedEvents: Exchange[] = []
  const observedFault = readFault(
    await failure("openai-compatible", answer(404, { error: "not found" }), "text", (e) => observedEvents.push(e)),
  )
  assert.equal(observedFault.status, 404)
  assert.equal(observedFault.format, "openai-compatible")
  assert.equal(observedFault.url, "https://api.openai.com/v1/chat/completions")
  const sse = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "some text\n\nand more" }, finish_reason: null }] },
    upstreamEvent,
  ]
    .map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
    .join("")
  const interrupted = readFault(
    await failure(
      "openai-compatible",
      async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
      "stream",
      observe,
    ),
  )
  assert.equal(interrupted.status, 200)
  assert.deepEqual(JSON.parse(interrupted.body!), upstreamEvent)
  const reply = events.at(-1)
  assert.ok(reply?.kind === "response")
  assert.equal(reply.body, "some text\n\nand more")
  assert.equal(reply.error, interrupted.body)
  events.length = 0
  const reset: Fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse.slice(0, sse.indexOf("\n\n") + 2)))
          setTimeout(() => controller.error(Object.assign(new Error("relay socket closed"), { code: "ECONNRESET" })), 5)
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  const broken = readFault(await failure("openai-compatible", reset, "stream", observe))
  assert.match(broken.body!, /relay socket closed/)
  assert.doesNotMatch(broken.body!, /choices/)
  const soFar = events.at(-1)
  assert.ok(soFar?.kind === "response")
  assert.equal(soFar.body, "some text\n\nand more")
  const internal = readFault(new Error("invariant failed"))
  assert.equal(internal.code, "internal")
  assert.match(internal.stack!, /invariant failed/)
  assert.equal(
    readFault(new ConnectionError({ code: "provider-no-key", message: "missing key" })).code,
    "provider-no-key",
  )
  assert.ok(!mask("Bearer relay-secret sk-test-0123456789abcdef").includes("relay-secret"))
})

test("faults mask credentials in headers even when short, and leave ordinary English intact", () => {
  const fault = readFault({
    name: "AI_APICallError",
    message: "https://u:p@relay.example/v1?access_token=xyz",
    responseBody: "Authorization: Bearer abc x-api-key: xyz123 github_pat_1234567890",
  })
  assert.equal(fault.message, "https://****@relay.example/v1?access_token=****")
  assert.equal(fault.body, "Authorization: Bearer **** x-api-key: **** github_pat_****")
  assert.equal(mask("Basic dXNlcjpwYXNz"), "Basic ****")
  const prose = "basic validation failed. The ring bearer finished Basic Training. key-moments. cookie: sweet"
  assert.equal(mask(prose), prose)
})

test("upstream faults classify retry reason and Retry-After by status, never by prose", () => {
  const cases: readonly [number, FaultReason, boolean][] = [
    [400, "invalid-request", false],
    [401, "unauthorized", false],
    [403, "forbidden", false],
    [408, "timeout", true],
    [429, "rate-limited", true],
    [503, "server", true],
  ]
  for (const [statusCode, reason, isRetryable] of cases) {
    const fault = readFault({
      name: "AI_APICallError",
      message: "please retry this",
      statusCode,
      responseHeaders: { "retry-after": "2" },
    })
    assert.equal(fault.reason, reason)
    assert.equal(fault.isRetryable, isRetryable)
    assert.equal(fault.retryAfter, 2)
  }
})

const events: Exchange[] = []

const observe: OnExchange = (e) => events.push(e)

const upstreamEvent = { error: { message: "upstream stopped", code: "private_code", detail: "raw relay field" } }

test("a dropped connection names its errno once, whether or not the message already opens with it", async () => {
  for (const [message, shown] of [
    [
      "ECONNRESET: The socket connection was closed unexpectedly.",
      "ECONNRESET: The socket connection was closed unexpectedly.",
    ],
    ["socket hang up", "ECONNRESET socket hang up"],
  ] as const) {
    const seen: Exchange[] = []
    const o = observer((e) => void seen.push(e), "m", "key")
    const dropped: Fetch = async () => {
      throw Object.assign(new Error(message), { code: "ECONNRESET" })
    }
    await o
      .wrap(dropped)("https://example.test", { method: "POST", body: "{}" })
      .catch(() => {})
    const answer = seen.find((e) => e.kind === "response")
    assert.equal(answer?.kind === "response" ? answer.error : undefined, shown)
  }
})

test("mask fast-path returns clean text verbatim and masks all credential formats", () => {
  const clean = "The silver lantern flickered across the quiet harbor stone."
  assert.equal(mask(clean), clean)
  assert.equal(mask("Cookie: session=abc123; theme=dark"), "Cookie: ****")
  assert.equal(mask("https://relay.example/v1?api_key=secret123"), "https://relay.example/v1?api_key=****")
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
  assert.equal(mask(`token ${jwt} ok`), "token **** ok")
})

test("exchange observer preserves redaction and request-before-response order after providerFetch in bind and decide", async () => {
  const longSecret = "vault-secret-long-1234567890"
  const shortSecret = "tok99"
  const order: string[] = []
  const observed: Exchange[] = []
  let wireBody = ""

  const m = bind(
    {
      id: "t-exchange",
      format: "anthropic",
      endpoint: { url: "https://api.anthropic.com", resolution: "format-default" },
      credential: { type: "api_key", key: "sk-ant-api03-real-connection-key-1234567890" },
      model: "claude-haiku-5-5",
    },
    {
      secrets: () => [longSecret, shortSecret],
      onExchange: (ev) => {
        order.push(ev.kind)
        observed.push(ev)
      },
      fetch: async (_input, init) => {
        order.push("fetch")
        wireBody = typeof init?.body === "string" ? init.body : ""
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      },
    },
  )

  await Effect.runPromise(text(m, [{ role: "user", content: `long=${longSecret} short=${shortSecret}` }]))
  assert.deepEqual(order, ["request", "fetch", "response"])
  // Wire body redacted longSecret (>= 8) but kept shortSecret (< 8) intact.
  assert.equal(wireBody.includes(longSecret), false)
  assert.equal(wireBody.includes(shortSecret), true)
  // Exchange observer masked both longSecret (via providerFetch) and shortSecret (via observer).
  const reqEv = observed[0]
  assert.equal(reqEv?.kind, "request")
  assert.equal(reqEv.body?.includes(longSecret), false)
  assert.equal(reqEv.body?.includes(shortSecret), false)

  // compileNativeDecision aligns with bind: providerFetch redacts before exchange.wrap observes.
  const decOrder: string[] = []
  const decObserved: Exchange[] = []
  let decWireBody = ""
  const dec = compileNativeDecision(
    {
      format: "google",
      model: ModelId.make("gemini-decision-1"),
      secret: SecretId.make("s"),
    },
    { value: "AIzaSyDecisionKeySecret0123456789abcdef" },
    {
      secrets: () => [longSecret, shortSecret],
      onExchange: (ev) => {
        decOrder.push(ev.kind)
        decObserved.push(ev)
      },
      fetch: async (_input, init) => {
        decOrder.push("fetch")
        decWireBody = typeof init?.body === "string" ? init.body : ""
        return Response.json({
          answers: { q0: { type: "noul", noul: 0.9, confidence: 0.9 } },
          usage: { total_input_tokens: 1, total_output_tokens: 0, total_tokens: 1 },
        })
      },
    },
  )
  await Effect.runPromise(
    dec.decide(`state long=${longSecret} short=${shortSecret}`, { q: { type: "boolean", instructions: "ok?" } }),
  )
  assert.deepEqual(decOrder, ["request", "fetch", "response"])
  assert.equal(decWireBody.includes(longSecret), false)
  assert.equal(decWireBody.includes(shortSecret), true)
  const decReq = decObserved[0]
  assert.equal(decReq?.kind, "request")
  assert.equal(decReq.body?.includes(longSecret), false)
  assert.equal(decReq.body?.includes(shortSecret), false)
})
