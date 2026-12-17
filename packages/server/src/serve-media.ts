// GET /__media/<sha256>.<ext>: a pool object as an immutable, cross-origin, inert file. The hash names the bytes and the
// extension their declared format (MEDIA_FORMATS, checked at install), so the answer never changes and never runs: no
// sniffing, a sandboxing CSP, and a type only from the closed list. Browser-safe: the Bun server, the Vite dev
// middleware and the in-WebView server all answer through it.
import { MEDIA_FORMATS, isMediaExt } from "@effect-tavern/runtime/src/media.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import type { MediaCas, MediaSlice } from "./media-cas.ts"

const MEDIA_PATH = /^\/__media\/([0-9a-f]{64})\.([a-z0-9]+)$/
export const mediaUrl = (hash: string, ext: string): string => `/__media/${hash}.${ext}`
export const isMediaPath = (pathname: string): boolean => MEDIA_PATH.test(pathname)

/** One `bytes=` range against `total`: a span (end clamped), "unsatisfiable", or none (no header, several ranges, or
 *  malformed: serve the whole). */
export const parseRange = (
  header: string | null,
  total: number,
): { start: number; end: number } | "unsatisfiable" | undefined => {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (!m[1] && !m[2])) return undefined
  if (!m[1]) {
    const suffix = Number(m[2])
    return suffix === 0 || total === 0 ? "unsatisfiable" : { start: Math.max(0, total - suffix), end: total - 1 }
  }
  const start = Number(m[1])
  const end = m[2] ? Number(m[2]) : Infinity
  if (end < start) return undefined
  return start >= total ? "unsatisfiable" : { start, end: Math.min(end, total - 1) }
}

const COMMON = {
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "cross-origin",
}
const CACHE = "public, max-age=31536000, immutable"

const matchesEtag = (header: string | null, etag: string) =>
  !!header &&
  header.split(",").some((t) => {
    const tag = t.trim()
    return tag === "*" || tag === etag || tag === `W/${etag}`
  })

/** The answer for a /__media/ request; none for any other path. */
export const serveMedia = async (request: Request, cas: MediaCas): Promise<Response | undefined> => {
  const m = MEDIA_PATH.exec(new URL(request.url, "http://media").pathname)
  if (!m) return undefined
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { ...COMMON, Allow: "GET, HEAD" } })
  const [, raw, ext] = m
  if (!isMediaExt(ext)) return new Response(null, { status: 404, headers: COMMON })
  const hash = ObjectId.make(raw)
  const etag = `"${hash}"`
  const head = request.method === "HEAD"
  const rangeHeader = request.headers.get("range")

  // A range or a HEAD learns the size from a one-byte read first, so a host's pool reads only what is sent.
  const probe = await cas.read(hash, head || rangeHeader ? { start: 0, end: 0 } : undefined)
  if (!probe) return new Response(null, { status: 404, headers: COMMON })
  const total = probe.totalBytes
  if (matchesEtag(request.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers: { ...COMMON, ETag: etag, "Cache-Control": CACHE } })

  const range = parseRange(rangeHeader, total)
  if (range === "unsatisfiable")
    return new Response(null, { status: 416, headers: { ...COMMON, "Content-Range": `bytes */${total}` } })
  const span = range ?? { start: 0, end: total - 1 }
  const headers: Record<string, string> = {
    ...COMMON,
    "Content-Type": MEDIA_FORMATS[ext].mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": CACHE,
    ETag: etag,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Length": String(span.end - span.start + 1),
    ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${total}` }),
  }
  const status = range ? 206 : 200
  if (head) return new Response(null, { status, headers })
  let slice: MediaSlice | undefined = probe
  if (rangeHeader) slice = await cas.read(hash, span)
  if (!slice) return new Response(null, { status: 404, headers: COMMON })
  return new Response(slice.body as BodyInit, { status, headers })
}
