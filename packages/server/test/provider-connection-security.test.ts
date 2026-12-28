import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Effect, Stream } from "effect"
import { configTestProviderOp } from "@effect-tavern/runtime/src/catalog/config.ts"
import { execute } from "@effect-tavern/runtime/src/catalog/execute.ts"
import { ModelId, NodeId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"

interface RecordedRequest {
  readonly path: string
  readonly method: string
  readonly headers: IncomingMessage["headers"]
  readonly body: string
}

const startDouble = async (
  respond: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> => {
  const requests: RecordedRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    req.on("end", () => {
      const record: RecordedRequest = {
        path: req.url ?? "/",
        method: req.method ?? "GET",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }
      requests.push(record)
      respond(record, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

const anthropicOk = (text = "ok") =>
  JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 4, output_tokens: 2 },
  })

const anthropicSse = (text = "收到。") =>
  [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("")

test("redacts vault secrets and high-confidence keys from outbound request bodies while preserving auth and local text", async () => {
  const server = await startDouble((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(anthropicSse("收到。"))
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const activeKey = "sk-ant-api03-live-provider-key-0123456789abcdef"
    const otherVaultSecret = "vault-external-mcp-secret-9988776655"
    const unvaultedGoogleKey = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456"
    const s1 = lib.secrets.add({ name: "Active", type: "api_key", value: activeKey })
    lib.secrets.add({ name: "Other", type: "api_key", value: otherVaultSecret })

    const pid = ProviderId.make("relay")
    const mid = ModelId.make("claude-test")
    lib.providers.put({
      id: pid,
      name: "Relay",
      enabled: true,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: server.url } },
      secret: s1.id,
      models: [{ id: mid }],
    })
    data.agents.write("builtin:narrator", { model: { provider: pid, model: mid } })

    const userText = `密码是星辰，出示令牌，学习 sk-learn。泄露测试：${activeKey} / ${otherVaultSecret}`
    const attachmentText = `note with ${otherVaultSecret} and ${unvaultedGoogleKey}`
    const frames = await Effect.runPromise(
      Stream.runCollect(
        lib.chats.open({
          settings: { mode: "playground" },
          input: {
            text: userText,
            attachments: [{ name: "notes.txt", mediaType: "text/plain", text: attachmentText }],
          },
        }),
      ),
    )
    const created = [...frames].find((f) => f.kind === "created")
    assert.ok(created && created.kind === "created")

    assert.ok(server.requests.length >= 1)
    for (const req of server.requests) {
      assert.equal(req.headers["x-api-key"], activeKey)
      assert.ok(!req.body.includes(activeKey))
      assert.ok(!req.body.includes(otherVaultSecret))
      assert.ok(!req.body.includes(unvaultedGoogleKey))
    }
    const sent = server.requests[0]
    assert.ok(sent.body.includes("密码是星辰，出示令牌，学习 sk-learn。"))
    assert.ok(sent.body.includes("泄露测试：**** / ****"))
    assert.ok(sent.body.includes("note with **** and ****"))

    // Local persisted chat text and attachment stay completely intact.
    const view = lib.chats.get(created.conversation)
    const turn = view.nodes[0]
    assert.equal(turn.input.text, userText)
    const attHash = turn.input.attachments?.[0]?.hash
    assert.ok(attHash)
    assert.equal(lib.chats.blob(created.conversation, attHash), attachmentText)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await server.close()
  }
})

test("incident snapshot freezes the exact URL that failed even if the player edits provider settings afterward", async () => {
  const server = await startDouble((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "wrong path" } }))
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const s = lib.secrets.add({ name: "Key", type: "api_key", value: "sk-proj-test-key-0123456789abcdef" })
    const pid = ProviderId.make("relay")
    const mid = ModelId.make("claude-test")
    lib.providers.put({
      id: pid,
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: `${server.url}/wrong-prefix` } },
      secret: s.id,
      models: [{ id: mid }],
    })
    data.agents.write("builtin:narrator", { model: { provider: pid, model: mid } })

    const frames = await Effect.runPromise(
      Stream.runCollect(lib.chats.open({ settings: { mode: "playground" }, input: { text: "hello" } })),
    )
    const created = [...frames].find((f) => f.kind === "created")
    assert.ok(created && created.kind === "created")
    const chatId: StoryId = created.conversation

    // Player edits provider endpoint to another host/format AFTER the call failed.
    lib.providers.put({
      id: pid,
      name: "Relay",
      enabled: true,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: "https://changed.example/v1" } },
      secret: s.id,
      models: [{ id: mid }],
    })

    const { chat } = lib.chats.chatIncident(chatId, NodeId.make(0))
    const grant = data.chats.grant(chat.id)
    assert.ok(grant)
    const expectedUrl = `${server.url}/wrong-prefix/chat/completions`
    assert.equal(grant.frozenEvidence.route?.url, expectedUrl)
    assert.equal(grant.frozenEvidence.route?.host, new URL(server.url).host)
    assert.equal(grant.frozenEvidence.route?.format, "openai-compatible")
    assert.equal(grant.frozenEvidence.request.upstream?.url, expectedUrl)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await server.close()
  }
})

test("config.testProvider tests a saved endpoint across wire formats without accepting arbitrary URLs", async () => {
  const server = await startDouble((req, res) => {
    if (req.path === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(anthropicOk("Hi!"))
      return
    }
    if (req.path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "claude-test" }] }))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "not found" } }))
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const key = "sk-ant-api03-probe-key-0123456789abcdef"
    const s = lib.secrets.add({ name: "Key", type: "api_key", value: key })
    const pid = ProviderId.make("relay")
    const mid = ModelId.make("claude-test")
    lib.providers.put({
      id: pid,
      name: "Relay",
      enabled: false, // works even before enabling the provider
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: server.url } },
      secret: s.id,
      models: [{ id: mid }],
    })
    const ctx = { surface: "chat" as const, authority: { kind: "owner" as const }, ports: lib.ports }

    // Default configured format (openai-compatible) hits /v1/chat/completions -> 404.
    const openaiProbe = (
      await Effect.runPromise(execute(configTestProviderOp, { provider: "relay", model: "claude-test" }, ctx))
    ).output as { probes: Array<{ ok: boolean; status: number; url: string; formats: string[] }> }
    assert.equal(openaiProbe.probes.length, 1)
    assert.equal(openaiProbe.probes[0].ok, false)
    assert.equal(openaiProbe.probes[0].status, 404)
    assert.equal(openaiProbe.probes[0].url, `${server.url}/v1/chat/completions`)

    // Retrying the SAME saved address with format: "anthropic" hits /v1/messages -> 200 ok!
    const anthProbe = (
      await Effect.runPromise(
        execute(configTestProviderOp, { provider: "relay", model: "claude-test", format: "anthropic" }, ctx),
      )
    ).output as { probes: Array<{ ok: boolean; status: number; url: string; formats: string[] }> }
    assert.equal(anthProbe.probes.length, 1)
    assert.equal(anthProbe.probes[0].ok, true)
    assert.equal(anthProbe.probes[0].status, 200)
    assert.equal(anthProbe.probes[0].url, `${server.url}/v1/messages`)
    assert.deepEqual(anthProbe.probes[0].formats, ["anthropic"])
    assert.equal(server.requests.at(-1)?.headers["x-api-key"], key)

    // Listing probe with alternate format on the saved address also works.
    const listProbe = (
      await Effect.runPromise(execute(configTestProviderOp, { provider: "relay", format: "anthropic" }, ctx))
    ).output as { probes: Array<{ ok: boolean; status: number; url: string }> }
    assert.equal(listProbe.probes[0].ok, true)
    assert.equal(listProbe.probes[0].url, `${server.url}/v1/models`)

    // Caller-supplied URL is structurally rejected.
    const bad = await Effect.runPromise(
      Effect.flip(execute(configTestProviderOp, { provider: "relay", url: "http://127.0.0.1:1" }, ctx)),
    )
    assert.equal(bad.code, "rejected")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await server.close()
  }
})
