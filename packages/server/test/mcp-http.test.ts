// Direct unit tests for mcpHttp body decoding (single-pass UTF-8, split multibyte chunks, and 2 MiB ceiling).
import assert from "node:assert/strict"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { mcpHttp } from "../src/mcp/http.ts"
import { MODERN } from "../src/mcp/protocol.ts"
import type { McpServer } from "../src/mcp/server.ts"

const makeHandler = () => {
  const seen: { method: string; params: Record<string, unknown> }[] = []
  const server: McpServer = {
    answer: (_id, method, params) => {
      seen.push({ method, params })
      return Effect.succeed({ echoed: params["text"] ?? null })
    },
    listen: () => ({ acknowledged: { resourceSubscriptions: [] }, updates: Stream.empty }),
  }
  const handler = mcpHttp(server, { kind: "token", token: "tok" }, () => false)
  return { handler, seen }
}

const modernHeaders = (method: string, extra?: Record<string, string>) => ({
  authorization: "Bearer tok",
  "content-type": "application/json",
  "mcp-protocol-version": MODERN,
  "mcp-method": method,
  ...extra,
})

const modernPayload = (text: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {
      text,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  })

test("mcpHttp decodes single-chunk and split-multibyte streamed UTF-8 bodies cleanly", async () => {
  const { handler } = makeHandler()
  const single = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: modernHeaders("tools/list"),
      body: modernPayload("你好世界 🎭"),
    }),
  )
  assert.equal(single.status, 200)
  assert.deepEqual((await single.json()).result, { echoed: "你好世界 🎭" })

  // Split a multi-byte UTF-8 sequence right across ReadableStream chunk boundaries.
  const raw = new TextEncoder().encode(modernPayload("春眠不觉晓，处处闻啼鸟 🌙"))
  const mid = Math.floor(raw.byteLength / 2)
  const chunked = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(raw.subarray(0, mid))
      controller.enqueue(new Uint8Array(0))
      controller.enqueue(raw.subarray(mid, mid + 1))
      controller.enqueue(raw.subarray(mid + 1))
      controller.close()
    },
  })
  const multi = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: modernHeaders("tools/list"),
      body: chunked,
    }),
  )
  assert.equal(multi.status, 200)
  assert.deepEqual((await multi.json()).result, { echoed: "春眠不觉晓，处处闻啼鸟 🌙" })
})

test("mcpHttp enforces the 2 MiB ceiling on both Content-Length and chunked streams", async () => {
  const { handler } = makeHandler()
  const declaredTooLarge = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: modernHeaders("tools/list", { "content-length": String(2 * 1024 * 1024 + 1) }),
      body: "{}",
    }),
  )
  assert.equal(declaredTooLarge.status, 413)

  const hugeStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(512 * 1024).fill(97)
      for (let i = 0; i < 5; i++) controller.enqueue(chunk)
      controller.close()
    },
  })
  const streamedTooLarge = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: modernHeaders("tools/list"),
      body: hugeStream,
    }),
  )
  assert.equal(streamedTooLarge.status, 413)
})
