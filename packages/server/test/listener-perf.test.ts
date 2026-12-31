// Listener gzip fast-path (Bun.gzipSync without response.clone) and dist/ static asset ETag + pre-compressed caching.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { app, listen } from "../src/listener.ts"

test("dist/ static assets emit ETag, honor 304, preserve no-cache on index.html, and serve pre-compressed gzip", async () => {
  const dist = await mkdtemp(join(tmpdir(), "tavern-listener-perf-"))
  await mkdir(join(dist, "assets"))
  const indexHtml = `<!doctype html><title>v1</title><!-- ${"x".repeat(2048)} -->`
  const bundleJs = `export const payload = ${JSON.stringify("y".repeat(3000))};\n`
  const tinyCss = "body{margin:0}"
  await writeFile(join(dist, "index.html"), indexHtml)
  await writeFile(join(dist, "assets", "app.js"), bundleJs)
  await writeFile(join(dist, "assets", "tiny.css"), tinyCss)

  const server = listen(
    app(async () => new Response("ok"), { dist, bind: "127.0.0.1", hosts: [], lang: "en" }),
    "127.0.0.1",
    0,
  )
  const base = `http://127.0.0.1:${server.port}`
  try {
    // 1. index.html: no-cache + ETag + pre-compressed gzip
    const r1 = await fetch(`${base}/`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get("cache-control"), "no-cache")
    assert.equal(r1.headers.get("content-encoding"), "gzip")
    assert.match(r1.headers.get("vary") ?? "", /accept-encoding/i)
    const etag1 = r1.headers.get("etag")
    assert.ok(etag1 && etag1.startsWith('W/"'))
    const gzBytes = new Uint8Array(await r1.arrayBuffer())
    assert.equal(Number(r1.headers.get("content-length")), gzBytes.byteLength)
    assert.equal(new TextDecoder().decode(Bun.gunzipSync(gzBytes)), indexHtml)

    // 2. If-None-Match on index.html returns 304 while preserving no-cache and ETag
    const r304 = await fetch(`${base}/stories/1`, { headers: { "if-none-match": etag1 } })
    assert.equal(r304.status, 304)
    assert.equal(r304.headers.get("etag"), etag1)
    assert.equal(r304.headers.get("cache-control"), "no-cache")
    assert.equal(await r304.text(), "")

    // Strong-form comparison and comma list also match weak ETag
    const strongTag = etag1.slice(2)
    const r304List = await fetch(`${base}/`, { headers: { "if-none-match": `"other", ${strongTag}` } })
    assert.equal(r304List.status, 304)

    // 3. Updating index.html on disk refreshes cache and ETag
    const indexHtmlV2 = `<!doctype html><title>v2</title><!-- ${"z".repeat(2100)} -->`
    await writeFile(join(dist, "index.html"), indexHtmlV2)
    const r2 = await fetch(`${base}/`, { headers: { "if-none-match": etag1, "accept-encoding": "identity" } })
    assert.equal(r2.status, 200)
    assert.notEqual(r2.headers.get("etag"), etag1)
    assert.equal(await r2.text(), indexHtmlV2)

    // 4. Static hashed JS asset: immutable + pre-compressed gzip + identity fallback + 304 + HEAD
    const jsGz = await fetch(`${base}/assets/app.js`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(jsGz.status, 200)
    assert.equal(jsGz.headers.get("cache-control"), "public, max-age=31536000, immutable")
    assert.equal(jsGz.headers.get("content-encoding"), "gzip")
    const jsEtag = jsGz.headers.get("etag")!
    assert.equal(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await jsGz.arrayBuffer()))), bundleJs)

    const jsPlain = await fetch(`${base}/assets/app.js`, {
      headers: { "accept-encoding": "identity" },
      decompress: false,
    })
    assert.equal(jsPlain.status, 200)
    assert.equal(jsPlain.headers.get("content-encoding"), null)
    assert.equal(await jsPlain.text(), bundleJs)

    const js304 = await fetch(`${base}/assets/app.js`, { headers: { "if-none-match": jsEtag } })
    assert.equal(js304.status, 304)
    assert.equal(js304.headers.get("cache-control"), "public, max-age=31536000, immutable")

    const jsHead = await fetch(`${base}/assets/app.js`, { method: "HEAD", headers: { "accept-encoding": "gzip" } })
    assert.equal(jsHead.status, 200)
    assert.equal(jsHead.headers.get("etag"), jsEtag)
    assert.equal(await jsHead.text(), "")

    // 5. Small asset (< 1024 bytes): not gzipped, still has ETag + 304
    const css = await fetch(`${base}/assets/tiny.css`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(css.status, 200)
    assert.equal(css.headers.get("content-encoding"), null)
    assert.ok(css.headers.get("etag"))
    assert.equal(await css.text(), tinyCss)
  } finally {
    await server.stop(true)
    await rm(dist, { recursive: true, force: true })
  }
})

test("gzipped fast-path compresses buffered and streaming responses without response.clone", async () => {
  const largeJson = JSON.stringify({ prose: "雨".repeat(2500) })
  const smallJson = JSON.stringify({ ok: true })
  const server = listen(
    async (r) => {
      const path = new URL(r.url).pathname
      if (path === "/buffered")
        return new Response(largeJson, { headers: { "content-type": "application/json; charset=utf-8" } })
      if (path === "/sized") {
        const bytes = new TextEncoder().encode(largeJson)
        return new Response(bytes, {
          headers: { "content-type": "application/json", "content-length": String(bytes.byteLength) },
        })
      }
      if (path === "/small") return new Response(smallJson, { headers: { "content-type": "application/json" } })
      if (path === "/stream") {
        const enc = new TextEncoder()
        const parts = [enc.encode("a".repeat(600)), enc.encode("b".repeat(700)), enc.encode("c".repeat(600))]
        let i = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (i < parts.length) controller.enqueue(parts[i++])
            else controller.close()
          },
        })
        return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } })
      }
      return new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream" } })
    },
    "127.0.0.1",
    0,
  )
  const base = `http://127.0.0.1:${server.port}`
  try {
    for (const path of ["/buffered", "/sized"]) {
      const r = await fetch(base + path, { headers: { "accept-encoding": "gzip" }, decompress: false })
      assert.equal(r.status, 200)
      assert.equal(r.headers.get("content-encoding"), "gzip")
      const bytes = new Uint8Array(await r.arrayBuffer())
      assert.equal(Number(r.headers.get("content-length")), bytes.byteLength)
      assert.equal(new TextDecoder().decode(Bun.gunzipSync(bytes)), largeJson)
    }

    const small = await fetch(`${base}/small`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(small.status, 200)
    assert.equal(small.headers.get("content-encoding"), null)
    assert.equal(await small.text(), smallJson)

    const streamed = await fetch(`${base}/stream`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(streamed.status, 200)
    assert.equal(streamed.headers.get("content-encoding"), "gzip")
    const out = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await streamed.arrayBuffer())))
    assert.equal(out, "a".repeat(600) + "b".repeat(700) + "c".repeat(600))

    const sse = await fetch(`${base}/sse`, { headers: { "accept-encoding": "gzip" }, decompress: false })
    assert.equal(sse.headers.get("content-encoding"), null)
    assert.equal(await sse.text(), "data: ok\n\n")
  } finally {
    await server.stop(true)
  }
})

test("gzipped offloads responses above 64 KiB on sized and buffered paths to streaming CompressionStream", async () => {
  const over64KiB = JSON.stringify({
    entries: Array.from({ length: 3000 }, (_, i) => ({ i, text: `turn-${i}-prose` })),
  })
  const over64KiBBytes = new TextEncoder().encode(over64KiB)
  assert.ok(over64KiBBytes.byteLength > 64 * 1024)

  const at64KiB = "a".repeat(64 * 1024)
  const at64KiBBytes = new TextEncoder().encode(at64KiB)
  assert.equal(at64KiBBytes.byteLength, 64 * 1024)

  const server = listen(
    async (r) => {
      const path = new URL(r.url).pathname
      if (path === "/sized-large") {
        return new Response(over64KiBBytes, {
          headers: { "content-type": "application/json", "content-length": String(over64KiBBytes.byteLength) },
        })
      }
      if (path === "/buffered-large") {
        return new Response(over64KiB, { headers: { "content-type": "application/json; charset=utf-8" } })
      }
      if (path === "/sized-boundary") {
        return new Response(at64KiBBytes, {
          headers: { "content-type": "text/plain", "content-length": String(at64KiBBytes.byteLength) },
        })
      }
      return new Response("not found", { status: 404 })
    },
    "127.0.0.1",
    0,
  )
  const base = `http://127.0.0.1:${server.port}`
  try {
    for (const path of ["/sized-large", "/buffered-large"]) {
      const r = await fetch(base + path, { headers: { "accept-encoding": "gzip" }, decompress: false })
      assert.equal(r.status, 200)
      assert.equal(r.headers.get("content-encoding"), "gzip")
      assert.match(r.headers.get("vary") ?? "", /accept-encoding/i)
      assert.equal(r.headers.get("content-length"), null)
      const bytes = new Uint8Array(await r.arrayBuffer())
      assert.equal(new TextDecoder().decode(Bun.gunzipSync(bytes)), over64KiB)
    }

    // Payloads <= 64 KiB stay on the fast sync path and keep exact content-length.
    const boundary = await fetch(`${base}/sized-boundary`, {
      headers: { "accept-encoding": "gzip" },
      decompress: false,
    })
    assert.equal(boundary.status, 200)
    assert.equal(boundary.headers.get("content-encoding"), "gzip")
    assert.match(boundary.headers.get("vary") ?? "", /accept-encoding/i)
    const boundaryBytes = new Uint8Array(await boundary.arrayBuffer())
    assert.equal(Number(boundary.headers.get("content-length")), boundaryBytes.byteLength)
    assert.equal(new TextDecoder().decode(Bun.gunzipSync(boundaryBytes)), at64KiB)
  } finally {
    await server.stop(true)
  }
})

test("dist/ static assets above 64 KiB compress asynchronously, share cold fills, and honor ETag/304/HEAD", async () => {
  const dist = await mkdtemp(join(tmpdir(), "tavern-listener-large-asset-"))
  await mkdir(join(dist, "assets"))
  const largeJsV1 = `export const data = ${JSON.stringify(Array.from({ length: 2500 }, (_, i) => `chunk-${i}-${"x".repeat(32)}`))};\n`
  assert.ok(Buffer.byteLength(largeJsV1) > 64 * 1024)
  await writeFile(join(dist, "assets", "large.js"), largeJsV1)

  const server = listen(
    app(async () => new Response("ok"), { dist, bind: "127.0.0.1", hosts: [], lang: "en" }),
    "127.0.0.1",
    0,
  )
  const base = `http://127.0.0.1:${server.port}`
  try {
    // Concurrent cold requests share the same async compression job and return identical headers/bytes.
    const coldResponses = await Promise.all(
      Array.from({ length: 4 }, () =>
        fetch(`${base}/assets/large.js`, { headers: { "accept-encoding": "gzip" }, decompress: false }),
      ),
    )
    const etags = new Set<string>()
    let gzLength = 0
    for (const r of coldResponses) {
      assert.equal(r.status, 200)
      assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable")
      assert.equal(r.headers.get("content-encoding"), "gzip")
      assert.match(r.headers.get("vary") ?? "", /accept-encoding/i)
      const etag = r.headers.get("etag")
      assert.ok(etag && etag.startsWith('W/"'))
      etags.add(etag)
      const bytes = new Uint8Array(await r.arrayBuffer())
      assert.equal(Number(r.headers.get("content-length")), bytes.byteLength)
      gzLength = bytes.byteLength
      assert.equal(new TextDecoder().decode(Bun.gunzipSync(bytes)), largeJsV1)
    }
    assert.equal(etags.size, 1)
    const etagV1 = [...etags][0]

    // 304 Not Modified
    const r304 = await fetch(`${base}/assets/large.js`, { headers: { "if-none-match": etagV1 } })
    assert.equal(r304.status, 304)
    assert.equal(r304.headers.get("etag"), etagV1)
    assert.equal(r304.headers.get("cache-control"), "public, max-age=31536000, immutable")
    assert.match(r304.headers.get("vary") ?? "", /accept-encoding/i)
    assert.equal(await r304.text(), "")

    // HEAD preserves content-encoding, content-length, etag, and empty body
    const rHead = await fetch(`${base}/assets/large.js`, {
      method: "HEAD",
      headers: { "accept-encoding": "gzip" },
      decompress: false,
    })
    assert.equal(rHead.status, 200)
    assert.equal(rHead.headers.get("etag"), etagV1)
    assert.equal(rHead.headers.get("content-encoding"), "gzip")
    assert.equal(Number(rHead.headers.get("content-length")), gzLength)
    assert.equal(await rHead.text(), "")

    // Identity fallback serves uncompressed bytes
    const rPlain = await fetch(`${base}/assets/large.js`, {
      headers: { "accept-encoding": "identity" },
      decompress: false,
    })
    assert.equal(rPlain.status, 200)
    assert.equal(rPlain.headers.get("content-encoding"), null)
    assert.equal(Number(rPlain.headers.get("content-length")), Buffer.byteLength(largeJsV1))
    assert.equal(await rPlain.text(), largeJsV1)

    // Updating the large file on disk invalidates the cache and re-compresses asynchronously
    const largeJsV2 = `export const data = ${JSON.stringify(Array.from({ length: 2600 }, (_, i) => `v2-chunk-${i}-${"y".repeat(32)}`))};\n`
    await writeFile(join(dist, "assets", "large.js"), largeJsV2)
    const rV2 = await fetch(`${base}/assets/large.js`, {
      headers: { "if-none-match": etagV1, "accept-encoding": "gzip" },
      decompress: false,
    })
    assert.equal(rV2.status, 200)
    assert.notEqual(rV2.headers.get("etag"), etagV1)
    assert.equal(rV2.headers.get("content-encoding"), "gzip")
    const v2Bytes = new Uint8Array(await rV2.arrayBuffer())
    assert.equal(Number(rV2.headers.get("content-length")), v2Bytes.byteLength)
    assert.equal(new TextDecoder().decode(Bun.gunzipSync(v2Bytes)), largeJsV2)
  } finally {
    await server.stop(true)
    await rm(dist, { recursive: true, force: true })
  }
})

test("event loop remains responsive with 5 ms timer ticks during 3 MiB gzip compression", async () => {
  const lines: string[] = []
  const targetBytes = 3 * 1024 * 1024
  let total = 0
  for (let i = 0; total < targetBytes; i++) {
    const line = `{"id":${i},"hash":"${((i * 2654435761) >>> 0).toString(36)}","prose":"Turn ${i} narrative in the tavern."}\n`
    lines.push(line)
    total += line.length
  }
  const largePayload = lines.join("").slice(0, targetBytes)
  const largePayloadBytes = new TextEncoder().encode(largePayload)

  const dist = await mkdtemp(join(tmpdir(), "tavern-listener-lag-"))
  await mkdir(join(dist, "assets"))
  await writeFile(join(dist, "assets", "bundle-a.js"), largePayload)
  await writeFile(join(dist, "assets", "bundle-b.js"), largePayload)

  const server = listen(
    app(
      async (req) => {
        const path = new URL(req.url).pathname
        if (path === "/sized") {
          return new Response(largePayloadBytes, {
            headers: { "content-type": "application/json", "content-length": String(largePayloadBytes.byteLength) },
          })
        }
        if (path === "/buffered") {
          return new Response(largePayload, { headers: { "content-type": "application/json" } })
        }
        return new Response("ok")
      },
      { dist, bind: "127.0.0.1", hosts: [], lang: "en" },
    ),
    "127.0.0.1",
    0,
  )
  const base = `http://127.0.0.1:${server.port}`
  try {
    // Warm up the server before measuring timer ticks.
    await fetch(`${base}/api/ok`)

    const intervalMs = 5
    let last = performance.now()
    let maxLagMs = 0
    let ticks = 0
    const timer = setInterval(() => {
      const now = performance.now()
      const lag = Math.max(0, now - last - intervalMs)
      if (lag > maxLagMs) maxLagMs = lag
      ticks++
      last = now
    }, intervalMs)

    try {
      for (const path of ["/api/sized", "/api/buffered", "/assets/bundle-a.js", "/assets/bundle-b.js"]) {
        const r = await fetch(`${base}${path}`, { headers: { "accept-encoding": "gzip" }, decompress: false })
        assert.equal(r.status, 200)
        assert.equal(r.headers.get("content-encoding"), "gzip")
        const gz = new Uint8Array(await r.arrayBuffer())
        assert.equal(new TextDecoder().decode(Bun.gunzipSync(gz)), largePayload)
      }
    } finally {
      clearInterval(timer)
    }

    assert.ok(ticks >= 4, `expected concurrent 5 ms timer ticks during 3 MiB compression, got ${ticks}`)
    assert.ok(maxLagMs < 200, `expected bounded event-loop lag during async gzip, got ${maxLagMs.toFixed(2)} ms`)
  } finally {
    await server.stop(true)
    await rm(dist, { recursive: true, force: true })
  }
})
