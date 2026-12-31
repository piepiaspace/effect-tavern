import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { text } from "../src/call.ts"
import { bind, type Fetch } from "../src/connection.ts"
import { compileNativeDecision } from "../src/decide.ts"
import {
  redactOutboundBody,
  redactOutboundText,
  redactSecretPatterns,
  replaceKnownSecrets,
  replaceKnownSecretsInJson,
} from "../src/redact.ts"
import { ModelId, SecretId } from "../src/ids.ts"

test("replaces known secrets longest-first and leaves short local placeholder keys intact in outbound bodies", () => {
  assert.equal(replaceKnownSecrets("token=abc-123456 and abc-123", ["abc-123", "abc-123456"]), "token=**** and ****")
  assert.deepEqual(replaceKnownSecretsInJson({ "k-secret": ["v", "prefix-k-secret-suffix"] }, ["k-secret"]), {
    "****": ["v", "prefix-****-suffix"],
  })
  // Short placeholders (e.g. local Ollama keys "k", "none", "ollama") must not corrupt prose in outbound bodies.
  const prose = "book none ollama local test-key-123456"
  assert.equal(
    redactOutboundText(prose, ["k", "none", "ollama", "local", "test-key-123456"]),
    "book none ollama local ****",
  )
})

test("redacts high-confidence unvaulted secrets while leaving ordinary roleplay prose untouched", () => {
  const samples = [
    ["Anthropic", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["OpenAI proj", "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["OpenAI legacy", "sk-0123456789abcdefghijT3BlbkFJ0123456789abcdefghij"],
    ["OpenAI alnum", "sk-0123456789abcdefghijklmnopqrstuvwxyz"],
    ["OpenRouter", "sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
    ["Gemini", "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456"],
    ["Groq", "gsk_0123456789abcdefghij0123456789"],
    ["xAI", "xai-0123456789abcdefghij0123456789"],
    ["GitHub", "ghp_0123456789abcdefghijklmnopqrstuvwxyz"],
    ["GitHub PAT", "github_pat_0123456789abcdef_0123456789abcdef"],
    ["Slack", "xoxb-1234567890-1234567890-abcdefghijklmno"],
    ["AWS", "AKIAIOSFODNN7EXAMPLE"],
    ["Stripe", "sk_live_0123456789abcdefghij"],
    ["PEM", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----"],
  ] as const
  for (const [label, secret] of samples) {
    assert.equal(redactSecretPatterns(`密钥：${secret} 结束`), "密钥：**** 结束", label)
  }

  const prose = [
    "守卫低声说：「密码是星辰与海，请出示令牌。」",
    "We trained a classifier with sk-learn and styled sk-button-primary.",
    "The ring bearer completed Basic Training with token=lantern and AIza.",
    "Authorization in the kingdom requires a royal seal, not a password.",
  ].join("\n")
  assert.equal(redactSecretPatterns(prose), prose)
})

test("preserves images, attachments, thinking signatures, inline base64 runs and prompt-cache determinism", () => {
  const imageData =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ" + "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456" + "A".repeat(80)
  const signature = "Eq0BCkgIARABGAI" + "AKIAIOSFODNN7EXAMPLE" + "B".repeat(120)
  const dataUri = `data:image/png;base64,${imageData}`
  const vaultSecret = 'vault-secret-"quoted"\\slash'

  const payload = {
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: `remember ${vaultSecret} and sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789`,
            signature,
          },
          { type: "redacted_thinking", data: signature },
        ],
      },
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: imageData } },
          { type: "image_url", image_url: { url: dataUri } },
          { inlineData: { mimeType: "image/png", data: imageData } },
          { thoughtSignature: signature },
          { type: "text", text: `inline ${imageData} next to sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789` },
        ],
      },
    ],
  }
  const raw = JSON.stringify(payload)
  const first = redactOutboundBody(raw, [vaultSecret])
  const second = redactOutboundBody(raw, [vaultSecret])
  assert.equal(first, second)

  const parsed = JSON.parse(first) as { messages: Array<{ content: unknown }> }
  const assistant = parsed.messages[0].content as [{ thinking: string; signature: string }, { data: string }]
  assert.equal(assistant[0].thinking, "remember **** and ****")
  assert.equal(assistant[0].signature, signature)
  assert.equal(assistant[1].data, signature)

  const user = parsed.messages[1].content as [
    { source: { data: string } },
    { image_url: { url: string } },
    { inlineData: { data: string } },
    { thoughtSignature: string },
    { text: string },
  ]
  assert.equal(user[0].source.data, imageData)
  assert.equal(user[1].image_url.url, dataUri)
  assert.equal(user[2].inlineData.data, imageData)
  assert.equal(user[3].thoughtSignature, signature)
  assert.equal(user[4].text, `inline ${imageData} next to ****`)

  // Unchanged request body returns the exact original string verbatim (no re-serialization).
  const cleanRaw = '{"messages":[{"role":"user","content":"普通剧情：出示令牌，学习 sk-learn。"}]}'
  assert.equal(redactOutboundBody(cleanRaw, [vaultSecret]), cleanRaw)
})

test("bind and decision connections redact outbound request bodies while keeping auth headers intact", async () => {
  const apiKey = "sk-ant-api03-real-connection-key-1234567890"
  const otherVaultSecret = "custom-mcp-vault-secret-987654321"
  const seen: { headers: Headers; body: string }[] = []
  const fakeFetch: Fetch = async (_input, init) => {
    seen.push({ headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" })
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }

  const m = bind(
    {
      id: "t",
      format: "anthropic",
      endpoint: { url: "https://api.anthropic.com", resolution: "format-default" },
      credential: { type: "api_key", key: apiKey },
      model: "claude-haiku-5-5",
    },
    { fetch: fakeFetch, secrets: () => [apiKey, otherVaultSecret] },
  )
  const reply = await Effect.runPromise(
    text(m, [
      {
        role: "user",
        content: `my keys: ${apiKey} and ${otherVaultSecret} and AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456 (sk-learn 密码)`,
      },
    ]),
  )
  assert.equal(reply.text, "ok")
  assert.equal(seen.length, 1)
  assert.equal(seen[0].headers.get("x-api-key"), apiKey)
  assert.ok(!seen[0].body.includes(apiKey))
  assert.ok(!seen[0].body.includes(otherVaultSecret))
  assert.ok(!seen[0].body.includes("AIzaSyAbCdEf"))
  assert.ok(seen[0].body.includes("my keys: **** and **** and **** (sk-learn 密码)"))

  // Decision model outbound body is redacted the same way while its auth header stays intact.
  const decisionSeen: { headers: Headers; body: string }[] = []
  const decisionFetch: Fetch = async (_input, init) => {
    decisionSeen.push({ headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" })
    return Response.json({
      answers: { q0: { type: "noul", noul: 0.94, confidence: 0.94 } },
      usage: { total_input_tokens: 1, total_output_tokens: 0, total_tokens: 1 },
    })
  }
  const decisionKey = "AIzaSyDecisionKeySecret0123456789abcdef"
  const dec = compileNativeDecision(
    {
      format: "google",
      model: ModelId.make("gemini-decision-1"),
      secret: SecretId.make("s"),
    },
    { value: decisionKey },
    { fetch: decisionFetch, secrets: () => [otherVaultSecret] },
  )
  await Effect.runPromise(
    dec.decide(`state holds ${otherVaultSecret}`, { q: { type: "boolean", instructions: "ok?" } }),
  )
  assert.equal(decisionSeen.length, 1)
  assert.equal(decisionSeen[0].headers.get("x-goog-api-key"), decisionKey)
  assert.ok(!decisionSeen[0].body.includes(otherVaultSecret))
  assert.ok(decisionSeen[0].body.includes("state holds ****"))
})

test("redacts JSON-escaped vault secrets with quotes, backslashes, and newlines, plus case-insensitive OpenRouter keys", () => {
  const multilineSecret = 'line1\n"quoted"\\slash\r\tline2'
  const uppercaseOrKey = "SK-OR-V1-0123456789ABCDEF0123456789ABCDEF"
  const raw = JSON.stringify({
    messages: [{ role: "user", content: `secret=${multilineSecret} and key=${uppercaseOrKey}` }],
  })
  // Raw JSON contains the escaped form, not the unescaped multiline secret.
  assert.equal(raw.includes(multilineSecret), false)
  const redacted = redactOutboundBody(raw, [multilineSecret])
  const parsed = JSON.parse(redacted) as { messages: Array<{ content: string }> }
  assert.equal(parsed.messages[0].content, "secret=**** and key=****")

  // Plain-text (non-JSON) fallback still redacts unescaped multiline secrets.
  const plain = `plain text with ${multilineSecret} end`
  assert.equal(redactOutboundBody(plain, [multilineSecret]), "plain text with **** end")
})

test("leaves base64 false-positive prefixes inside images, signatures, and inline blobs byte-intact and verbatim", () => {
  const imageWithPrefixes =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ" +
    "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456" +
    "AKIAIOSFODNN7EXAMPLE" +
    "A".repeat(80)
  const signatureWithPrefixes =
    "Eq0BCkgIARABGAI" + "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" + "B".repeat(120)
  const dataUri = `data:image/png;base64,${imageWithPrefixes}`

  const raw = JSON.stringify({
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "ordinary thoughts", signature: signatureWithPrefixes },
          { type: "redacted_thinking", data: signatureWithPrefixes },
        ],
      },
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: imageWithPrefixes } },
          { type: "image_url", image_url: { url: dataUri } },
          { inlineData: { mimeType: "image/png", data: imageWithPrefixes } },
          { thoughtSignature: signatureWithPrefixes },
          { type: "text", text: `inline blob ${imageWithPrefixes} ok` },
        ],
      },
    ],
  })
  // Even though prefixes appear inside opaque/base64 fields and trigger the slow path,
  // nothing is altered and the exact original string is returned verbatim without re-serialization.
  const origStringify = JSON.stringify
  let stringifyCalls = 0
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls++
    return origStringify(...args)
  }) as typeof JSON.stringify
  try {
    const out = redactOutboundBody(raw, ["vault-secret-not-present-12345"])
    assert.equal(out, raw)
    assert.equal(stringifyCalls, 0)
  } finally {
    JSON.stringify = origStringify
  }
})

test("fast-path pre-filter skips JSON.parse and JSON.stringify on clean payloads", () => {
  const chunk =
    "The lantern swayed gently over the cobbled harbor street while sk-learn and password prose passed by. ".repeat(50)
  const cleanPayload = JSON.stringify({
    model: "claude-sonnet-4-5",
    messages: Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Turn ${i}: ${chunk}`,
    })),
  })
  const secrets = Array.from({ length: 10 }, (_, i) => `vault-secret-token-${i}-abcdefghij123456`)

  const origParse = JSON.parse
  const origStringify = JSON.stringify
  let parseCalls = 0
  let stringifyCalls = 0
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls++
    return origParse(...args)
  }) as typeof JSON.parse
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls++
    return origStringify(...args)
  }) as typeof JSON.stringify
  try {
    const out = redactOutboundBody(cleanPayload, secrets)
    assert.equal(out, cleanPayload)
    assert.equal(parseCalls, 0, "clean payload must not call JSON.parse")
    assert.equal(stringifyCalls, 0, "clean payload must not call JSON.stringify")
  } finally {
    JSON.parse = origParse
    JSON.stringify = origStringify
  }
})
