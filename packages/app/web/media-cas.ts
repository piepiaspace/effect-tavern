// The app's media pool (server src/media-cas.ts `MediaCas`) over Go's /__media (media.go): the bytes travel as plain
// requests on the page's own scheme and never cross the library's /__db bridge. Same-origin and outside /api, so
// web/host.ts's fetch hands every request here straight to the web view's own.
import type { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { assertHash, type MediaCas, type MediaSlice } from "@effect-tavern/server/src/media-cas.ts"

const failed = async (what: string, r: Response) =>
  new Error(`The app's media pool could not ${what}: ${(await r.text()).trim() || r.status}`)

// `bytes s-e/total`, or `bytes *\/total` for a range past the end
const contentRange = (header: string | null) => {
  const m = header && /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(header.trim())
  return m ? { start: m[1] && Number(m[1]), end: m[2] && Number(m[2]), total: Number(m[3]) } : undefined
}

export const hostMediaCas = (fetch: typeof globalThis.fetch = globalThis.fetch): MediaCas => ({
  has: async (hash) => {
    const r = await fetch(`/__media/${hash}`, { method: "HEAD" })
    if (r.status === 404) return false
    if (!r.ok) throw await failed("look for an object", r)
    return true
  },
  put: async (hash, bytes) => {
    assertHash(hash, bytes)
    // as bytes: WebKit hands a custom scheme's handler no body at all for a Blob
    const r = await fetch(`/__media/${hash}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes as Uint8Array<ArrayBuffer>,
    })
    if (!r.ok) throw await failed("keep a file", r)
  },
  read: async (hash, range) => {
    const r = await fetch(`/__media/${hash}`, {
      ...(range && { headers: { range: `bytes=${range.start}-${range.end ?? ""}` } }),
    })
    if (r.status === 404) return undefined
    if (r.status === 416 && range) {
      // past the end (an empty object, say): nothing to read, as the memory pool answers it
      const total = contentRange(r.headers.get("content-range"))?.total ?? 0
      return { body: new Uint8Array(0), totalBytes: total, start: range.start, end: range.start - 1 }
    }
    if (!r.ok) throw await failed("read a file", r)
    const body = await r.blob()
    const span = r.status === 206 ? contentRange(r.headers.get("content-range")) : undefined
    if (span && typeof span.start === "number" && typeof span.end === "number")
      return { body, totalBytes: span.total, start: span.start, end: span.end } satisfies MediaSlice
    return { body, totalBytes: body.size, start: 0, end: body.size - 1 } satisfies MediaSlice
  },
  deleteMany: async (hashes: readonly ObjectId[]) => {
    if (!hashes.length) return
    const r = await fetch("/__media/gc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hashes }),
    })
    if (!r.ok) throw await failed("let files go", r)
  },
})
