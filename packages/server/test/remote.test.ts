// `readHttps` streams response chunks through `ReadableStream.getReader()` rather than `Symbol.asyncIterator`
// (absent in WebKit prior to 26.4), preserving split multi-byte UTF-8 sequences and cancelling streams over `CARD_BYTES`.
import { test } from "vite-plus/test"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import assert from "node:assert/strict"
import { createServer as createHttpServer } from "node:http"
import { createServer as createTcpServer, type AddressInfo } from "node:net"
import { outboundPublic } from "../src/proxy-host.ts"
import { readHttps, readHttpsBytes } from "../src/remote.ts"
import { Refused } from "../src/shelf.ts"

const saved = (ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator]
delete (ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator]

test("a remote body is read whole within its limits", async () => {
  try {
    const bytes = new TextEncoder().encode("id: 雨夜刀客\ntitle: 江湖路远\n")
    // Split inside a 3-byte UTF-8 character ("夜" = e5 a4 9c) across chunks.
    const chunks = [bytes.subarray(0, 8), bytes.subarray(8, 9), bytes.subarray(9)]
    const chunked = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const part of chunks) c.enqueue(part)
            c.close()
          },
        }),
      )) as unknown as typeof fetch

    assert.equal(
      await readHttps("https://cards.example/wuxia.yaml", { fetch: chunked }),
      "id: 雨夜刀客\ntitle: 江湖路远\n",
    )

    // A body without `content-length` whose streamed chunks cross `CARD_BYTES` is cancelled and refused.
    let cancelled = false
    const oversized = (async () => {
      const block = new Uint8Array(1 << 20)
      let sent = 0
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(block)
            sent += block.byteLength
            if (sent > CARD_BYTES + (2 << 20)) c.close()
          },
          cancel() {
            cancelled = true
          },
        }),
      )
    }) as unknown as typeof fetch

    await assert.rejects(
      readHttps("https://cards.example/huge.yaml", { fetch: oversized, code: "link-unreadable" }),
      (e: unknown) => e instanceof Refused && e.code === "link-unreadable" && /too large/.test(e.message),
    )
    assert.equal(cancelled, true)
  } finally {
    if (saved !== undefined)
      (ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = saved
  }
})

test("non-public destinations and embedded credentials are refused before fetching", async () => {
  const asked: string[] = []
  const spy = (async (input: string | URL | Request) => {
    asked.push(String(input instanceof Request ? input.url : input))
    return new Response("unexpected")
  }) as typeof fetch

  for (const url of [
    "https://127.0.0.1/card.yaml",
    "https://[::1]/card.yaml",
    "https://localhost/card.yaml",
    "https://sub.localhost/card.yaml",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/card.yaml",
    "https://172.16.0.1/card.yaml",
    "https://192.168.1.1/card.yaml",
    "https://100.64.0.1/card.yaml",
    "https://0.0.0.0/card.yaml",
    "https://224.0.0.1/card.yaml",
    "https://[::ffff:127.0.0.1]/card.yaml",
    "https://[fc00::1]/card.yaml",
    "https://[fe80::1]/card.yaml",
    "https://user:pass@cards.example/card.yaml",
  ]) {
    asked.length = 0
    await assert.rejects(
      readHttps(url, { fetch: spy, code: "link-unreadable" }),
      (e: unknown) => e instanceof Refused && e.code === "link-unreadable" && e.status === 502,
      url,
    )
    assert.deepEqual(asked, [], url)
  }
})

test("redirects are followed manually, bounded, and validated on every hop", async () => {
  const asked: Array<{ url: string; redirect?: RequestRedirect }> = []
  let cancelledBodies = 0
  const redirectResponse = (status: number, location?: string) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("redirect"))
        },
        cancel() {
          cancelledBodies += 1
        },
      }),
      { status, ...(location !== undefined && { headers: { location } }) },
    )

  const spy = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input instanceof Request ? input.url : input)
    asked.push({ url: target, redirect: init?.redirect })
    const parsed = new URL(target)
    if (parsed.pathname === "/ok-1") return redirectResponse(302, "https://cdn.example/ok-2")
    if (parsed.hostname === "cdn.example" && parsed.pathname === "/ok-2") return redirectResponse(307, "/final.yaml")
    if (parsed.hostname === "cdn.example" && parsed.pathname === "/final.yaml") return new Response("id: ok\n")
    if (parsed.pathname === "/to-http") return redirectResponse(302, "http://cards.example/plain")
    if (parsed.pathname === "/to-loopback") return redirectResponse(302, "https://127.0.0.1/secret")
    if (parsed.pathname === "/to-localhost") return redirectResponse(302, "https://localhost/secret")
    if (parsed.pathname === "/to-creds") return redirectResponse(302, "https://u:p@cdn.example/card")
    if (parsed.pathname === "/no-location") return redirectResponse(302)
    if (parsed.pathname === "/loop") return redirectResponse(302, "/loop")
    return new Response("missing", { status: 404 })
  }) as typeof fetch

  // Valid multi-hop public HTTPS redirect works and passes redirect: "manual"
  assert.equal(await readHttps("https://cards.example/ok-1", { fetch: spy }), "id: ok\n")
  assert.deepEqual(asked, [
    { url: "https://cards.example/ok-1", redirect: "manual" },
    { url: "https://cdn.example/ok-2", redirect: "manual" },
    { url: "https://cdn.example/final.yaml", redirect: "manual" },
  ])
  assert.equal(cancelledBodies, 2)

  // Downgrade to http:// is rejected before issuing the second hop
  asked.length = 0
  await assert.rejects(
    readHttps("https://cards.example/to-http", { fetch: spy }),
    (e: unknown) => e instanceof Refused && e.code === "depot-unreadable" && /redirected off https/.test(e.message),
  )
  assert.deepEqual(asked, [{ url: "https://cards.example/to-http", redirect: "manual" }])

  // Redirect to loopback, localhost, or embedded credentials is rejected before issuing the second hop
  for (const path of ["/to-loopback", "/to-localhost", "/to-creds", "/no-location"]) {
    asked.length = 0
    await assert.rejects(
      readHttps(`https://cards.example${path}`, { fetch: spy, code: "link-unreadable" }),
      (e: unknown) => e instanceof Refused && e.code === "link-unreadable",
      path,
    )
    assert.deepEqual(asked, [{ url: `https://cards.example${path}`, redirect: "manual" }], path)
  }

  // Redirect loops stop at 5 redirects (6 total requests)
  asked.length = 0
  await assert.rejects(
    readHttps("https://cards.example/loop", { fetch: spy }),
    (e: unknown) => e instanceof Refused && e.code === "depot-unreadable" && /too many redirects/.test(e.message),
  )
  assert.equal(asked.length, 6)
})

test("live loopback listeners and proxies receive zero connections for blocked targets", async () => {
  const tcpHits: number[] = []
  const tcpServer = createTcpServer((socket) => {
    tcpHits.push(1)
    socket.destroy()
  })
  tcpServer.listen(0, "127.0.0.1")
  await new Promise<void>((resolve) => tcpServer.once("listening", resolve))

  const httpHits: string[] = []
  const httpServer = createHttpServer((req, res) => {
    httpHits.push(req.url ?? "")
    res.end("ok")
  })
  httpServer.listen(0, "127.0.0.1")
  await new Promise<void>((resolve) => httpServer.once("listening", resolve))

  try {
    const tcpPort = (tcpServer.address() as AddressInfo).port
    const httpPort = (httpServer.address() as AddressInfo).port

    await assert.rejects(
      readHttpsBytes(`https://127.0.0.1:${tcpPort}/direct-probe.json`, { maxBytes: 4096 }),
      (e: unknown) => e instanceof Refused && e.code === "depot-unreadable",
    )
    await assert.rejects(
      readHttpsBytes(`https://localhost:${tcpPort}/direct-probe.json`, { maxBytes: 4096 }),
      (e: unknown) => e instanceof Refused && e.code === "depot-unreadable",
    )

    // Even with an explicit HTTP proxy configured, blocked targets never reach the proxy.
    for (const blocked of [
      `https://127.0.0.1:${tcpPort}/secret`,
      "https://10.0.0.1/secret",
      "https://sub.localhost/secret",
      `http://127.0.0.1:${httpPort}/downgrade`,
    ]) {
      await assert.rejects(outboundPublic(blocked, undefined, `http://127.0.0.1:${httpPort}`), /blocked|not an https/)
    }

    assert.deepEqual(tcpHits, [])
    assert.deepEqual(httpHits, [])
  } finally {
    tcpServer.close()
    httpServer.close()
  }
})
