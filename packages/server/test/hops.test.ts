// The two fetches of ours between a player and a model that answers in its own time: the server's to a provider
// (proxy-host.ts) and a client's to a server (wire.ts `over`). Each has a five-minute limit of its library's own that has
// to be told off, on every route a request can take; what ends a request is its signal.
import assert from "node:assert/strict"
import { createServer } from "node:net"
import { Agent, ProxyAgent, Socks5ProxyAgent } from "undici/index.js"
import { afterEach, test, vi } from "vite-plus/test"
import { outbound } from "../src/proxy-host.ts"
import { over } from "../src/wire.ts"

afterEach(() => vi.restoreAllMocks())

/** A model that never answers, and what tells that a request reached it. */
const silent = async (use: (port: number, reached: Promise<void>) => Promise<void>) => {
  const reached = Promise.withResolvers<void>()
  const server = createServer((socket) => {
    socket.once("data", () => reached.resolve())
    socket.on("error", () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    await use((server.address() as { port: number }).port, reached.promise)
  } finally {
    server.close()
  }
}

test("a request to a provider has no time limit on any route, and its signal ends it at once", async () => {
  const routes: readonly [
    { readonly prototype: Agent | ProxyAgent | Socks5ProxyAgent; readonly name: string },
    (at: string) => string | false,
  ][] = [
    [Agent, () => false],
    [ProxyAgent, (at: string) => `http://${at}`],
    [Socks5ProxyAgent, (at: string) => `socks5://${at}`],
  ]
  for (const [kind, proxy] of routes)
    await silent(async (port, reached) => {
      const sent = vi.spyOn(kind.prototype, "dispatch")
      const stop = new AbortController()
      const at = `127.0.0.1:${port}`
      const answer = outbound(`http://${at}/v1/messages`, { signal: stop.signal }, proxy(at))
      const ended = assert.rejects(answer, { name: "AbortError" })
      await reached
      const { headersTimeout, bodyTimeout } = sent.mock.calls[0][0]
      assert.deepEqual([kind.name, headersTimeout, bodyTimeout], [kind.name, 0, 0])
      stop.abort()
      await ended
    })
})

test("a client's request to a server that is waiting on a model has no time limit", async () => {
  const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"))
  const stop = new AbortController()
  await over("http://127.0.0.1:1/api")(
    new Request("http://tavern/chats/1", { method: "POST", body: "{}", signal: stop.signal }),
  )
  const init = sent.mock.calls[0][1] as RequestInit & { timeout?: unknown }
  assert.equal(init.timeout, false)
  stop.abort()
  assert.equal(init.signal?.aborted, true)
})
