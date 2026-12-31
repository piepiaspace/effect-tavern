import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Effect, Stream } from "effect"
import { bind, type Trace } from "../src/connection.ts"
import { fake } from "../src/fake.ts"
import { CallCadenceRef, GEMINI_CACHE_OFF_HEADER, zoned } from "../src/cache.ts"
import { replyText, stream, text, type Message } from "../src/call.ts"
import { wire } from "../src/messages.ts"
import { bodyFetch } from "../src/wire-body.ts"

/** A breakpoint as compileCache (cache.ts) writes it for Anthropic: what wire() carries through. */
const breakpoint = <M extends Message>(m: M, ttl?: "1h"): M => ({
  ...m,
  providerOptions: { ...m.providerOptions, anthropic: { cacheControl: { type: "ephemeral", ...(ttl && { ttl }) } } },
})

// [sys, usr, sys, asst, sys]; the last one carries a cache breakpoint, which must survive the role change
const sys = (content: string): Message => ({ role: "system", content })
const seq: Message[] = [
  sys("head"),
  { role: "user", content: "line" },
  sys("directive"),
  { role: "assistant", content: "prose" },
  breakpoint(sys("lore")),
]
const roles = (ms: Message[]) => ms.map((m) => m.role)

test("anthropic and gemini: the leading system stays, all mid systems become user", () => {
  assert.deepEqual(roles(wire("anthropic", seq)), ["system", "user", "user", "assistant", "user"])
  assert.deepEqual(roles(wire("gemini", seq)), ["system", "user", "user", "assistant", "user"])
})

test("openai-compatible: unchanged", () => {
  assert.deepEqual(wire("openai-compatible", seq), seq)
})

test("content and the breakpoint marker ride through the role change", () => {
  for (const f of ["anthropic", "gemini"] as const) {
    const last = wire(f, seq)[4]
    assert.equal(last.content, "lore")
    assert.deepEqual(last.providerOptions, { anthropic: { cacheControl: { type: "ephemeral" } } })
  }
})

test("a list of system messages only stays system on gemini", () => {
  assert.deepEqual(roles(wire("gemini", [sys("a"), sys("b")])), ["system", "system"])
  assert.throws(() => wire("anthropic", ending("assistant"), false), /prefill/)
  assert.equal(wire("anthropic", ending("user"), false).length, 7) // an assistant inside, a user at the end: accepted
  assert.equal(wire("anthropic", ending("assistant"), true).length, 7) // a continuation where the connection takes one
  assert.equal(wire("anthropic", ending("assistant")).length, 7) // a bare Model (no capability said): unchanged
})

// prefill: a connection that takes none rejects a request ending in an assistant message (a hat tail's), and only that
const ending = (role: "user" | "assistant"): Message[] => [
  ...seq,
  { role: "assistant", content: "A" },
  { role, content: "end" },
]

test("A reader that stops after the first text delta must cancel the outstanding provider request", async () => {
  let signal: AbortSignal | undefined
  const model = fake((request) => {
    signal = request.abortSignal
    return { text: "A response with more text still to come.", delay: 1 }
  })
  await Effect.runPromise(
    stream(model, seq).pipe(
      Stream.filter((part) => part.type === "text-delta"),
      Stream.take(1),
      Stream.runDrain,
    ),
  )
  assert.equal(signal?.aborted, true)
})

// Structured Hat messages: paired tool-call + tool-result handshakes, assistant reasoning, and mid-conversation system rewrites
test("Structured Hat messages: paired tool-call + tool-result handshakes, assistant reasoning", async () => {
  const toolCall: Message = {
    role: "assistant",
    content: [
      { type: "reasoning", text: "Checking protocol state." },
      { type: "tool-call", toolCallId: "hat_call_head_0", toolName: "init_shell", input: { mode: "story" } },
    ],
  }
  const toolResult: Message = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "hat_call_head_0",
        toolName: "init_shell",
        output: { type: "text", value: "ready" },
      },
    ],
  }

  // 1. Mid-conversation `system` directly after `tool` rewrites to `user` on anthropic and gemini, stays `system` on openai-compatible
  const afterTool: Message[] = [sys("top"), { role: "user", content: "go" }, toolCall, toolResult, sys("after-tool")]
  assert.deepEqual(roles(wire("anthropic", afterTool, false)), ["system", "user", "assistant", "tool", "user"])
  assert.deepEqual(roles(wire("gemini", afterTool, false)), ["system", "user", "assistant", "tool", "user"])
  assert.deepEqual(roles(wire("openai-compatible", afterTool, false)), [
    "system",
    "user",
    "assistant",
    "tool",
    "system",
  ])

  // 2. Non-system lead at index 0 (`head === 0`): anthropic and gemini rewrite subsequent system messages to `user`
  // so @ai-sdk/anthropic never hoists later system blocks above `narrate.lead`
  const leadNonSys: Message[] = [
    { role: "user", content: "lead-u" },
    { role: "assistant", content: "lead-a" },
    sys("narrate-role"),
    sys("frame"),
    { role: "user", content: "turn-in" },
    sys("turn-dir"),
  ]
  assert.deepEqual(roles(wire("anthropic", leadNonSys, false)), ["user", "assistant", "user", "user", "user", "user"])
  assert.deepEqual(roles(wire("gemini", leadNonSys, false)), ["user", "assistant", "user", "user", "user", "user"])
  assert.deepEqual(roles(wire("openai-compatible", leadNonSys, false)), [
    "user",
    "assistant",
    "system",
    "system",
    "user",
    "system",
  ])

  // 3. Prefill rule with tool handshake vs reasoning-only assistant tail
  const endsWithTool: Message[] = [sys("top"), { role: "user", content: "go" }, toolCall, toolResult]
  assert.equal(wire("anthropic", endsWithTool, false).at(-1)?.role, "tool")
  const reasoningOnlyTail: Message[] = [
    sys("top"),
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "reasoning", text: "Let me consider the scene..." }] },
  ]
  assert.throws(() => wire("openai-compatible", reasoningOnlyTail, false), /prefill/)
  assert.equal(wire("openai-compatible", reasoningOnlyTail, true).at(-1)?.role, "assistant")
  // anthropic: unsigned reasoning is never sent, so a reasoning-only assistant goes away instead of going out as content []
  assert.deepEqual(roles(wire("anthropic", reasoningOnlyTail, false)), ["system", "user"])
  const signature = { anthropic: { signature: "sig" } }
  const mixed: Message[] = [
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "written" },
        { type: "reasoning", text: "signed", providerOptions: signature },
        { type: "text", text: "prose" },
      ],
    },
    { role: "user", content: "more" },
  ]
  assert.deepEqual(wire("anthropic", mixed)[1]?.content, [
    { type: "reasoning", text: "signed", providerOptions: signature },
    { type: "text", text: "prose" },
  ])
  assert.equal(wire("gemini", mixed)[1], mixed[1])

  // 4. `replyText` formats reasoning + tool-call + text and ignores `tool` role messages
  assert.equal(
    replyText([toolCall, toolResult, { role: "assistant", content: [{ type: "text", text: "Final prose." }] }]),
    'Checking protocol state.\ninit_shell {"mode":"story"}\nFinal prose.',
  )

  // 5. Real AI SDK v7 prompt converters serialize paired tool handshakes + cache breakpoints cleanly across all 3 formats
  for (const format of ["anthropic", "gemini", "openai-compatible"] as const) {
    const traces: Trace[] = []
    const bound = bind(
      {
        id: `wire-${format}`,
        format,
        endpoint: { url: "https://mock.local", resolution: "format-default" },
        credential: { type: "api_key", key: "test-key" },
        model:
          format === "anthropic" ? "claude-sonnet-4-5" : format === "gemini" ? "gemini-2.5-flash" : "deepseek-chat",
        capabilities: { prefill: true },
        ...(format === "anthropic" && { headers: { "uSeR-aGeNt": "Custom/1.0", "X-Session-Id": "own" } }),
      },
      {
        onTrace: (t) => traces.push(t),
        traceBody: true,
        ...(format !== "gemini" && { session: "story-1" }),
        fetch: async (_input, init) => {
          // the connection's own header, else the story's conversation, else one of the bound model's own
          const session = new Headers(init?.headers).get("x-session-id")
          if (format === "gemini") assert.match(session ?? "", /^[0-9a-f-]{36}$/)
          else assert.equal(session, format === "anthropic" ? "own" : "story-1")
          assert.equal(
            new Headers(init?.headers).get("user-agent"),
            format === "anthropic" ? "Custom/1.0" : "effect-tavern",
          )
          if (format === "anthropic") {
            return Response.json({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 5, output_tokens: 1 },
            })
          }
          if (format === "gemini") {
            return Response.json({
              candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
            })
          }
          return Response.json({
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 1,
            model: "deepseek-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          })
        },
      },
    )
    const promptMsgs: Message[] = [
      sys("Head system"),
      { role: "user", content: "Open shell" },
      toolCall,
      breakpoint(toolResult, "1h"),
      sys("After handshake"),
      { role: "user", content: "Player turn" },
    ]
    const out = await Effect.runPromise(text(bound, promptMsgs, { effort: "off", maxOutputTokens: 16 }))
    assert.equal(out.text, "ok")
    const body = JSON.parse(traces[0].body!)
    if (format === "anthropic") {
      assert.equal(body.system[0].text, "Head system")
      const toolUse = body.messages[1].content.find((p: { type: string }) => p.type === "tool_use")
      assert.deepEqual(toolUse, {
        type: "tool_use",
        id: "hat_call_head_0",
        name: "init_shell",
        input: { mode: "story" },
      })
      const toolRes = body.messages[2].content.find((p: { type: string }) => p.type === "tool_result")
      assert.equal(toolRes.tool_use_id, "hat_call_head_0")
      assert.equal(toolRes.content, "ready")
      assert.deepEqual(toolRes.cache_control, { type: "ephemeral", ttl: "1h" })
      // `sys("After handshake")` was rewritten to `user` right after `toolResult`
      assert.ok(body.messages[2].content.some((p: { type: string; text?: string }) => p.text === "After handshake"))
    } else if (format === "gemini") {
      assert.equal(body.systemInstruction.parts[0].text, "Head system")
      const fnCall = body.contents[1].parts.find((p: { functionCall?: unknown }) => p.functionCall)
      assert.equal(fnCall.functionCall.name, "init_shell")
      assert.deepEqual(fnCall.functionCall.args, { mode: "story" })
      const fnRes = body.contents[2].parts[0].functionResponse
      assert.equal(fnRes.name, "init_shell")
      assert.equal(fnRes.response.content, "ready")
    } else {
      assert.equal(body.messages[2].reasoning_content, "Checking protocol state.")
      assert.equal(body.messages[2].tool_calls[0].id, "hat_call_head_0")
      assert.equal(body.messages[2].tool_calls[0].function.name, "init_shell")
      assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"mode":"story"}')
      assert.equal(body.messages[3].role, "tool")
      assert.equal(body.messages[3].tool_call_id, "hat_call_head_0")
      assert.equal(body.messages[3].content, "ready")
      assert.equal(body.messages[4].role, "system")
    }
  }
})

test("a call's cache reaches each vendor as compiled: Gemini's cache_control seen by the observer, Anthropic's breakpoints, nothing on OpenAI-compatible", async () => {
  for (const format of ["anthropic", "gemini", "openai-compatible"] as const) {
    for (const mode of ["session", "burst", "oneshot", "wrapped", "conn-off"] as const) {
      const observedBodies: string[] = []
      let seenHeaders: Headers | undefined
      const bound = bind(
        {
          id: `t/${format}/${mode}`,
          format,
          endpoint: { url: "https://example.test", resolution: "format-default" },
          credential: { type: "api_key", key: "k" },
          model: format === "gemini" ? "gemini-4-hydrogen" : "m",
          cache: mode === "conn-off" ? "off" : "1h",
        },
        {
          onExchange: (ev) => {
            if (ev.kind === "request" && ev.body) observedBodies.push(ev.body)
          },
          fetch: async (_input, init) => {
            seenHeaders = new Headers(init?.headers)
            if (format === "anthropic") {
              return Response.json({
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "m",
                content: [{ type: "text", text: "ok" }],
                stop_reason: "end_turn",
                usage: { input_tokens: 5, output_tokens: 1 },
              })
            }
            if (format === "gemini") {
              return Response.json({
                candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
              })
            }
            return Response.json({
              id: "chatcmpl-1",
              object: "chat.completion",
              created: 1,
              model: "m",
              choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
            })
          },
        },
      )
      const msgs: Message[] = [zoned(sys("head"), "static"), { role: "user", content: "hi" }]
      const call = text(bound, msgs, {
        effort: "off",
        maxOutputTokens: 16,
        ...(mode === "wrapped" && { wrapped: true }),
      })
      const out = await Effect.runPromise(
        mode === "oneshot"
          ? call
          : call.pipe(Effect.provideService(CallCadenceRef, mode === "burst" ? "burst" : "session")),
      )
      assert.equal(out.text, "ok")
      assert.equal(seenHeaders?.has("x-tavern-cache-control"), false)
      const body = JSON.parse(observedBodies[0])
      const off = mode !== "session" && mode !== "burst"
      if (format === "gemini") {
        if (off) assert.deepEqual(body.cache_control, { mode: "off" })
        else assert.equal("cache_control" in body, false)
      } else if (format === "anthropic") {
        // a burst's steps come back within minutes: the short lifetime, whatever the connection keeps
        if (off) assert.equal(body.system[0].cache_control, undefined)
        else if (mode === "burst") assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" })
        else assert.deepEqual(body.system[0].cache_control, { type: "ephemeral", ttl: "1h" })
      } else {
        assert.equal("cache_control" in body, false)
      }
      assert.doesNotMatch(observedBodies[0], /"zone"/)
    }
  }
})

test("bodyFetch skips JSON.stringify when Gemini or Anthropic bodies need no rewriting", async () => {
  const send = async (
    format: "gemini" | "anthropic",
    rawBody: string,
    headers?: Record<string, string>,
  ): Promise<{ body: string; headers: Headers; stringifyCalls: number }> => {
    let seenBody = ""
    let seenHeaders = new Headers()
    const wrapped = bodyFetch(format, async (_input, init) => {
      seenBody = typeof init?.body === "string" ? init.body : ""
      seenHeaders = new Headers(init?.headers)
      return new Response("{}", { status: 200 })
    })
    const origStringify = JSON.stringify
    let stringifyCalls = 0
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls++
      return origStringify(...args)
    }) as typeof JSON.stringify
    try {
      await wrapped("https://example.test", { method: "POST", headers, body: rawBody })
    } finally {
      JSON.stringify = origStringify
    }
    return { body: seenBody, headers: seenHeaders, stringifyCalls }
  }

  // Gemini: clean alternating turns, cache on -> zero JSON.stringify, exact verbatim body.
  const cleanGemini = JSON.stringify({
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "hello" }] },
      { role: "user", parts: [{ text: "next" }] },
    ],
  })
  const r1 = await send("gemini", cleanGemini)
  assert.equal(r1.stringifyCalls, 0)
  assert.equal(r1.body, cleanGemini)

  // Gemini: adjacent same-role turns -> merged and re-serialized.
  const adjacentGemini = JSON.stringify({
    contents: [
      { role: "user", parts: [{ text: "a" }] },
      { role: "user", parts: [{ text: "b" }] },
    ],
  })
  const r2 = await send("gemini", adjacentGemini)
  assert.equal(r2.stringifyCalls, 1)
  assert.deepEqual(JSON.parse(r2.body), {
    contents: [{ role: "user", parts: [{ text: "a" }, { text: "b" }] }],
  })

  // Gemini: cache off without existing cache_control -> adds cache_control and strips internal header.
  const r3 = await send("gemini", cleanGemini, { [GEMINI_CACHE_OFF_HEADER]: "off" })
  assert.equal(r3.stringifyCalls, 1)
  assert.equal(r3.headers.has(GEMINI_CACHE_OFF_HEADER), false)
  assert.deepEqual(JSON.parse(r3.body).cache_control, { mode: "off" })

  // Gemini: cache off when cache_control already exists -> strips header, skips JSON.stringify.
  const withCacheControl = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    cache_control: { mode: "off" },
  })
  const r4 = await send("gemini", withCacheControl, { [GEMINI_CACHE_OFF_HEADER]: "off" })
  assert.equal(r4.stringifyCalls, 0)
  assert.equal(r4.headers.has(GEMINI_CACHE_OFF_HEADER), false)
  assert.equal(r4.body, withCacheControl)

  // Anthropic: clean user-first request with no tool_use -> zero JSON.stringify, exact verbatim body.
  const cleanAnthropic = JSON.stringify({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
  })
  const r5 = await send("anthropic", cleanAnthropic)
  assert.equal(r5.stringifyCalls, 0)
  assert.equal(r5.body, cleanAnthropic)

  // Anthropic: assistant-first request -> prepends opening user turn and re-serializes.
  const assistantFirst = JSON.stringify({
    messages: [{ role: "assistant", content: "greeting" }],
  })
  const r6 = await send("anthropic", assistantFirst)
  assert.equal(r6.stringifyCalls, 1)
  assert.equal(JSON.parse(r6.body).messages[0].role, "user")
})
