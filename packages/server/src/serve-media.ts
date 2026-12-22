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

type RangeSpec =
  | { readonly kind: "span"; readonly start: number; readonly end?: number }
  | { readonly kind: "suffix"; readonly length: number }

const parseRangeSpec = (header: string | null): RangeSpec | undefined => {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (!m[1] && !m[2])) return undefined
  if (!m[1]) return { kind: "suffix", length: Number(m[2]) }
  const start = Number(m[1])
  if (!m[2]) return { kind: "span", start }
  const end = Number(m[2])
  return end < start ? undefined : { kind: "span", start, end }
}

/** One `bytes=` range against `total`: a span (end clamped), "unsatisfiable", or none (no header, several ranges, or
 *  malformed: serve the whole). */
export const parseRange = (
  header: string | null,
  total: number,
): { start: number; end: number } | "unsatisfiable" | undefined => {
  const spec = parseRangeSpec(header)
  if (!spec) return undefined
  if (spec.kind === "suffix")
    return spec.length === 0 || total === 0
      ? "unsatisfiable"
      : { start: Math.max(0, total - spec.length), end: total - 1 }
  return spec.start >= total ? "unsatisfiable" : { start: spec.start, end: Math.min(spec.end ?? Infinity, total - 1) }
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
  // Content-addressed ETag: revalidate with an existence check alone so 304s never read body bytes.
  if (matchesEtag(request.headers.get("if-none-match"), etag)) {
    if (!(await cas.has(hash))) return new Response(null, { status: 404, headers: COMMON })
    return new Response(null, { status: 304, headers: { ...COMMON, ETag: etag, "Cache-Control": CACHE } })
  }

  const head = request.method === "HEAD"
  const rangeHeader = request.headers.get("range")
  const spec = parseRangeSpec(rangeHeader)
  // A direct span range reads the requested slice in one call; only HEAD or a suffix range probes one byte first.
  const firstRange =
    head || spec?.kind === "suffix"
      ? { start: 0, end: 0 }
      : spec?.kind === "span"
        ? { start: spec.start, ...(spec.end !== undefined && { end: spec.end }) }
        : undefined
  const first = await cas.read(hash, firstRange)
  if (!first) return new Response(null, { status: 404, headers: COMMON })

  const total = first.totalBytes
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
  const slice: MediaSlice | undefined =
    spec?.kind === "suffix" && (first.start !== span.start || first.end !== span.end)
      ? await cas.read(hash, span)
      : first
  if (!slice) return new Response(null, { status: 404, headers: COMMON })
  return new Response(slice.body as BodyInit, { status, headers })
}
