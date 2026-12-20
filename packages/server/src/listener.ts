// The one port a player reaches: every request through the gate (request-gate.ts), the session's wire under /api, the
// cards' bundle files, the client build under everything else, and text bodies gzipped on the way out. What the API
// answers is serve.ts's; this file only carries it.
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { extname, join, resolve, sep } from "node:path"
import type { MediaCas } from "./media-cas.ts"
import { refuse, type Gate } from "./request-gate.ts"
import { SLACK } from "./serve.ts"
import { isMediaPath, serveMedia } from "./serve-media.ts"
import type { Wire } from "./wire.ts"

const encoder = new TextEncoder()
const MIN_GZIP_BYTES = 1024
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
    if (
      !/^(text\/(?!event-stream)|application\/(?:json|yaml|javascript)\b|image\/svg\+xml\b)/i.test(type) ||
      response.headers.has("content-encoding")
    )
      return response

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
      if (Number(length) < MIN_GZIP_BYTES) return new Response(body, init)
    } else {
      // Probe only the prefix for responses without a known byte length.
      const probe = response.clone().body!.getReader()
      let bytes = 0
      try {
        while (bytes < MIN_GZIP_BYTES) {
          const next = await probe.read()
          if (next.done) return new Response(response.body, init)
          bytes += next.value.byteLength
        }
      } finally {
        void probe.cancel()
      }
    }
    headers.set("content-encoding", "gzip")
    headers.delete("content-length")
    return new Response(response.body.pipeThrough(new CompressionStream("gzip")), init)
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
  const text = (status: number, s: string, headers?: Record<string, string>) =>
    new Response(encoder.encode(s), { status, ...(headers && { headers }) })
  return async (request: Request): Promise<Response> => {
    // a Host no URL can carry makes no URL either: the gate refuses it by its Host alone
    const at = URL.parse(request.url)
    // MCP's endpoint (outside-door.ts) is the API's too, at the path its clients are told
    const mcp = at?.pathname === "/mcp"
    const toApi = !at || mcp || at.pathname === "/api" || at.pathname.startsWith("/api/")
    const refused = refuse(request, toApi ? "api" : isMediaPath(at.pathname) ? "media" : "page", gate)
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
    if (await content.exists()) {
      return new Response(content, {
        headers: {
          "content-length": String(content.size),
          "content-type": types[extname(asset).slice(1)] ?? "application/octet-stream",
          "cache-control": page ? "no-cache" : "public, max-age=31536000, immutable",
        },
      })
    }
    return text(404, page ? "no client build: vp build in packages/client" : "not found", {
      "content-type": "text/plain",
    })
  }
}
