// The one port a player reaches: every request through the gate (request-gate.ts), the session's wire under /api, the
// cards' bundle files, the client build under everything else, and text bodies gzipped on the way out. What the API
// answers is serve.ts's; this file only carries it.
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { extname, join, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { gzip as gzipCallback } from "node:zlib"
import { ifNoneMatchMatches } from "./http-etag.ts"
import type { MediaCas } from "./media-cas.ts"
import { prepareGate, refuse, type Gate } from "./request-gate.ts"
import { SLACK } from "./serve.ts"
import { isMediaPath, serveMedia } from "./serve-media.ts"
import type { Wire } from "./wire.ts"

const encoder = new TextEncoder()
const MIN_GZIP_BYTES = 1024
const MAX_SYNC_GZIP_BYTES = 64 * 1024
const MAX_CACHED_ASSET_BYTES = 8 * 1024 * 1024
const COMPRESSIBLE_TYPE = /^(text\/(?!event-stream)|application\/(?:json|yaml|javascript)\b|image\/svg\+xml\b)/i
const PENDING = Symbol("pending")

const canSyncGzip = typeof Bun !== "undefined" && typeof Bun.gzipSync === "function"
const gzipAsyncRaw = promisify(gzipCallback)

const gzipAsync = async (raw: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
  const buf = await gzipAsyncRaw(raw)
  if (buf.byteOffset !== 0 || buf.byteLength !== buf.buffer.byteLength || !(buf.buffer instanceof ArrayBuffer)) {
    return new Uint8Array(buf)
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

const concatBytes = (chunks: readonly Uint8Array<ArrayBuffer>[], total: number): Uint8Array<ArrayBuffer> => {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** An explicit gzip preference takes precedence over the wildcard. */
const acceptsGzip = (value: string): boolean => {
  let wildcard = false
  for (const entry of value.toLowerCase().split(",")) {
    const [name, weight] = entry.trim().split(/\s*;\s*/)
    const accepted =
      weight === undefined ||
      (/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(weight) && Number(weight.split("=")[1]) > 0)
    if (name === "gzip") return accepted
    if (name === "*") wildcard = accepted
  }
  return wildcard
}
/** Text bodies go out gzipped to a client that takes it: a preview or a client chunk is a quarter of its size, which
 *  a phone on another machine's Wi-Fi feels and loopback does not. The turn stream stays raw: gzip would hold its
 *  events back until a block fills. */
const gzipped =
  (fetch: Wire): Wire =>
  async (request) => {
    const response = await fetch(request)
    const type = response.headers.get("content-type") ?? ""
    if (!COMPRESSIBLE_TYPE.test(type) || response.headers.has("content-encoding")) return response

    const headers = new Headers(response.headers)
    if (
      !headers
        .get("vary")
        ?.split(",")
        .some((token) => ["*", "accept-encoding"].includes(token.trim().toLowerCase()))
    )
      headers.append("vary", "Accept-Encoding")
    const init = { status: response.status, statusText: response.statusText, headers }
    if (request.method === "HEAD" || response.status === 204 || response.status === 304) {
      void response.body?.cancel()
      return new Response(null, init)
    }
    const body = response.body
    if (!body || !acceptsGzip(request.headers.get("accept-encoding") ?? "")) return new Response(body, init)

    const length = headers.get("content-length")
    if (length !== null) {
      const size = Number(length)
      if (Number.isFinite(size) && size < MIN_GZIP_BYTES) return new Response(body, init)
      if (canSyncGzip && Number.isFinite(size) && size <= MAX_SYNC_GZIP_BYTES) {
        const raw = new Uint8Array(await response.arrayBuffer())
        if (raw.byteLength < MIN_GZIP_BYTES) return new Response(raw, init)
        const zipped = Bun.gzipSync(raw)
        headers.set("content-encoding", "gzip")
        headers.set("content-length", String(zipped.byteLength))
        return new Response(zipped, init)
      }
      headers.set("content-encoding", "gzip")
      headers.delete("content-length")
      return new Response(body.pipeThrough(new CompressionStream("gzip")), init)
    }

    // Probe directly from the stream without cloning/teeing the body.
    const reader = body.getReader()
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let bytes = 0
    while (bytes < MIN_GZIP_BYTES) {
      const next = await reader.read()
      if (next.done) {
        const raw = concatBytes(chunks, bytes)
        headers.set("content-length", String(raw.byteLength))
        return new Response(raw, init)
      }
      if (next.value.byteLength) {
        chunks.push(next.value)
        bytes += next.value.byteLength
      }
    }

    // Buffered responses (e.g. Response.json / new Response(text)) end immediately on the next read:
    // compress them synchronously with Bun.gzipSync instead of spinning up a Web CompressionStream.
    let pendingRead: ReturnType<typeof reader.read> | undefined
    if (canSyncGzip && bytes <= MAX_SYNC_GZIP_BYTES) {
      const read = reader.read()
      const probe = await Promise.race([
        read,
        new Promise<typeof PENDING>((res) => queueMicrotask(() => queueMicrotask(() => res(PENDING)))),
      ])
      if (probe !== PENDING) {
        if (probe.done) {
          const zipped = Bun.gzipSync(concatBytes(chunks, bytes))
          headers.set("content-encoding", "gzip")
          headers.set("content-length", String(zipped.byteLength))
          return new Response(zipped, init)
        }
        if (probe.value.byteLength) {
          chunks.push(probe.value)
          bytes += probe.value.byteLength
        }
      } else {
        pendingRead = read
        read.catch(() => {})
      }
    }

    let nextRead = pendingRead
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
      },
      async pull(controller) {
        for (;;) {
          const next = nextRead ? await nextRead : await reader.read()
          nextRead = undefined
          if (next.done) {
            controller.close()
            return
          }
          if (next.value.byteLength) {
            controller.enqueue(next.value)
            return
          }
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
    headers.set("content-encoding", "gzip")
    headers.delete("content-length")
    return new Response(stream.pipeThrough(new CompressionStream("gzip")), init)
  }
/** A turn can spend longer than the default HTTP idle timeout waiting for the model. */
export const listen = (fetch: Wire, hostname: string, port: number) =>
  Bun.serve({
    fetch: gzipped(fetch),
    hostname,
    port,
    development: false,
    idleTimeout: 0,
    maxRequestBodySize: BUNDLE_UPLOAD_BYTES + SLACK,
  })

const types: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
}

interface CachedAsset {
  readonly size: number
  readonly mtimeMs: number
  readonly etag: string
  readonly contentType: string
  readonly compressible: boolean
  readonly raw: Uint8Array<ArrayBuffer>
  readonly gzip?: Uint8Array<ArrayBuffer>
}

interface PendingAsset {
  readonly size: number
  readonly mtimeMs: number
  readonly token: symbol
  readonly promise: Promise<CachedAsset>
}

/** The whole tavern on one port, what a phone runs: the session's wire under /api (the prefix stripped, as Vite's
 *  mount does) and at /mcp, and under everything else the client build (`vp build` → packages/client/dist): a path with an
 *  extension is that file (hashed assets cached for good) or a 404, any other path is index.html, the client's own;
 *  under /__media/ the cards' bundle files (serve-media.ts). Every request passes the gate first (request-gate.ts).
 *  Without dist, only /api is served. */
export const app = (
  api: Wire,
  { dist, media, ...gate }: Gate & { readonly dist?: string | undefined; readonly media?: MediaCas | undefined },
): Wire => {
  const root = dist && resolve(dist)
  const preparedGate = prepareGate(gate)
  // Bounded strictly by existing files under `root` (never caches misses).
  const assetCache = new Map<string, CachedAsset>()
  const assetPending = new Map<string, PendingAsset>()
  const text = (status: number, s: string, headers?: Record<string, string>) =>
    new Response(encoder.encode(s), { status, ...(headers && { headers }) })
  return async (request: Request): Promise<Response> => {
    // a Host no URL can carry makes no URL either: the gate refuses it by its Host alone
    const at = URL.parse(request.url)
    // MCP's endpoint (outside-door.ts) is the API's too, at the path its clients are told
    const mcp = at?.pathname === "/mcp"
    const toApi = !at || mcp || at.pathname === "/api" || at.pathname.startsWith("/api/")
    const refused = refuse(request, toApi ? "api" : isMediaPath(at.pathname) ? "media" : "page", preparedGate)
    if (refused) return refused
    if (!at) return text(400, "bad url")
    if (toApi) {
      return api(
        new Request(new URL((mcp ? at.pathname : at.pathname.slice(4) || "/") + at.search, request.url), {
          method: request.method,
          headers: request.headers,
          signal: request.signal,
          ...(request.body && { body: request.body, duplex: "half" }),
        }),
      )
    }
    // a card's bundle files, by hash, beside the API: what an opaque sandbox and a WebView's own loads reach
    const served = media && (await serveMedia(request, media))
    if (served) return served
    if (!root) return text(404, "not found")
    let path: string
    try {
      path = decodeURIComponent(at.pathname)
    } catch {
      return text(400, "bad path")
    }
    if (path.includes("\0")) return text(400, "bad path")
    const file = resolve(root, `.${path}`)
    const page = !extname(path) || !file.startsWith(root + sep)
    const asset = page ? join(root, "index.html") : file
    const content = Bun.file(asset)
    const stat = await content.stat().catch(() => undefined)
    if (!stat || !stat.isFile()) {
      assetCache.delete(asset)
      assetPending.delete(asset)
      return text(404, page ? "no client build: vp build in packages/client" : "not found", {
        "content-type": "text/plain",
      })
    }
    const cacheControl = page ? "no-cache" : "public, max-age=31536000, immutable"
    const contentType = types[extname(asset).slice(1)] ?? "application/octet-stream"
    const compressible = COMPRESSIBLE_TYPE.test(contentType)
    const readMethod = request.method === "GET" || request.method === "HEAD"

    if (stat.size <= MAX_CACHED_ASSET_BYTES) {
      let entry = assetCache.get(asset)
      if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
        const inflight = assetPending.get(asset)
        if (inflight && inflight.size === stat.size && inflight.mtimeMs === stat.mtimeMs) {
          entry = await inflight.promise
        } else {
          const token = Symbol()
          const promise = (async (): Promise<CachedAsset> => {
            const raw = new Uint8Array(await content.arrayBuffer())
            const digest = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 32)
            const gzip =
              compressible && raw.byteLength >= MIN_GZIP_BYTES
                ? canSyncGzip && raw.byteLength <= MAX_SYNC_GZIP_BYTES
                  ? Bun.gzipSync(raw)
                  : await gzipAsync(raw)
                : undefined
            const built: CachedAsset = {
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              etag: `W/"${digest}"`,
              contentType,
              compressible,
              raw,
              ...(gzip && { gzip }),
            }
            if (assetPending.get(asset)?.token === token) {
              assetCache.set(asset, built)
            }
            return built
          })().finally(() => {
            if (assetPending.get(asset)?.token === token) {
              assetPending.delete(asset)
            }
          })
          assetPending.set(asset, { size: stat.size, mtimeMs: stat.mtimeMs, token, promise })
          entry = await promise
        }
      }
      if (readMethod && ifNoneMatchMatches(request.headers.get("if-none-match"), entry.etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            etag: entry.etag,
            "cache-control": cacheControl,
            ...(entry.compressible && { vary: "Accept-Encoding" }),
          },
        })
      }
      const sendGzip = entry.gzip !== undefined && acceptsGzip(request.headers.get("accept-encoding") ?? "")
      const payload = sendGzip ? entry.gzip! : entry.raw
      const headers: Record<string, string> = {
        "content-length": String(payload.byteLength),
        "content-type": entry.contentType,
        "cache-control": cacheControl,
        etag: entry.etag,
        ...(entry.compressible && { vary: "Accept-Encoding" }),
        ...(sendGzip && { "content-encoding": "gzip" }),
      }
      return new Response(request.method === "HEAD" ? null : payload, { status: 200, headers })
    }

    const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`
    if (readMethod && ifNoneMatchMatches(request.headers.get("if-none-match"), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": cacheControl,
          ...(compressible && { vary: "Accept-Encoding" }),
        },
      })
    }
    return new Response(request.method === "HEAD" ? null : content, {
      headers: {
        "content-length": String(stat.size),
        "content-type": contentType,
        "cache-control": cacheControl,
        etag,
        ...(compressible && { vary: "Accept-Encoding" }),
      },
    })
  }
}
