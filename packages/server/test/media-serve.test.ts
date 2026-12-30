// The media pool and its route: both pools keep idempotent, hash-checked objects and read ranges; the fs pool lands
// each object by rename and leaves no temp file. /__media/ answers whole, HEAD, ranged, unsatisfiable and revalidated
// reads with the inert cross-origin headers, and refuses other methods, foreign extensions and unknown hashes.
import { describe, expect, test } from "vite-plus/test"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hashBytes, type ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { fsMediaCas } from "../src/media-cas-fs.ts"
import { memoryMediaCas, sliceBytes, type MediaCas } from "../src/media-cas.ts"
import { mediaUrl } from "@effect-tavern/runtime/src/generated-media.ts"
import { parseRange, serveMedia } from "../src/serve-media.ts"

const bytes = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff)
const hash = hashBytes(bytes)
const other = hashBytes(Uint8Array.of(1, 2, 3))

const pools: [string, () => { cas: MediaCas; root?: string; done: () => void }][] = [
  ["memory", () => ({ cas: memoryMediaCas(), done: () => {} })],
  [
    "fs",
    () => {
      const root = mkdtempSync(join(tmpdir(), "tavern-media-"))
      return { cas: fsMediaCas(root), root, done: () => rmSync(root, { recursive: true, force: true }) }
    },
  ],
]

describe.each(pools)("%s pool", (_, make) => {
  test("put, has, read whole and ranged, deleteMany twice", async () => {
    const { cas, done } = make()
    try {
      expect(await cas.has(hash)).toBe(false)
      expect(await cas.read(hash)).toBeUndefined()
      await cas.put(hash, bytes)
      await cas.put(hash, bytes)
      expect(await cas.has(hash)).toBe(true)
      const whole = (await cas.read(hash))!
      expect([whole.start, whole.end, whole.totalBytes]).toEqual([0, 4095, 4096])
      expect(await sliceBytes(whole)).toEqual(bytes)
      const part = (await cas.read(hash, { start: 10, end: 19 }))!
      expect([part.start, part.end, part.totalBytes]).toEqual([10, 19, 4096])
      expect(await sliceBytes(part)).toEqual(bytes.subarray(10, 20))
      const tail = (await cas.read(hash, { start: 4000 }))!
      expect(await sliceBytes(tail)).toEqual(bytes.subarray(4000))
      await cas.deleteMany([hash, other])
      await cas.deleteMany([hash])
      expect(await cas.has(hash)).toBe(false)
    } finally {
      done()
    }
  })

  test("bytes that do not hash to the name are refused", async () => {
    const { cas, done } = make()
    try {
      await expect(cas.put(other, bytes)).rejects.toThrow(/hash to/)
      expect(await cas.has(other)).toBe(false)
    } finally {
      done()
    }
  })
})

describe("fs pool", () => {
  test("objects sit at sha256/<ab>/<hash>, no temp file left, bad names never touch the disk", async () => {
    const root = mkdtempSync(join(tmpdir(), "tavern-media-"))
    try {
      const cas = fsMediaCas(root)
      await Promise.all([cas.put(hash, bytes), cas.put(hash, bytes)])
      await expect(cas.put(other, bytes)).rejects.toThrow()
      expect(readdirSync(join(root, "sha256", hash.slice(0, 2)))).toEqual([hash])
      expect(readdirSync(join(root, "sha256")).sort()).toEqual([hash.slice(0, 2)])
      // oxlint-disable-next-line tavern/no-id-assertion -- a forged id, to show the pool refuses it before the fs.
      const bad = "../../etc/passwd" as ObjectId
      await expect(cas.has(bad)).rejects.toThrow(/not a media hash/)
      await expect(cas.deleteMany([bad])).rejects.toThrow(/not a media hash/)
      // oxlint-disable-next-line tavern/no-id-assertion -- a forged id, as above.
      await expect(cas.put(hash.toUpperCase() as ObjectId, bytes)).rejects.toThrow(/not a media hash/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test("parseRange", () => {
  expect(parseRange(null, 100)).toBeUndefined()
  expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 })
  expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 })
  expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 })
  expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 })
  expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 })
  expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable")
  expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable")
  expect(parseRange("bytes=0-1,5-9", 100)).toBeUndefined()
  expect(parseRange("bytes=9-0", 100)).toBeUndefined()
  expect(parseRange("bytes=-", 100)).toBeUndefined()
  expect(parseRange("items=0-1", 100)).toBeUndefined()
})

describe.each(pools)("serveMedia over the %s pool", (_, make) => {
  const get = (cas: MediaCas, path: string, init?: RequestInit) =>
    serveMedia(new Request(`http://localhost${path}`, init), cas)
  const url = mediaUrl(hash, "png")
  const inert = (r: Response) => {
    expect(r.headers.get("access-control-allow-origin")).toBe("*")
    expect(r.headers.get("x-content-type-options")).toBe("nosniff")
    expect(r.headers.get("cross-origin-resource-policy")).toBe("cross-origin")
  }
  const full = (r: Response) => {
    inert(r)
    expect(r.headers.get("content-type")).toBe("image/png")
    expect(r.headers.get("accept-ranges")).toBe("bytes")
    expect(r.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(r.headers.get("etag")).toBe(`"${hash}"`)
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
  }
  const withPool = async (fn: (cas: MediaCas) => Promise<void>) => {
    const { cas, done } = make()
    try {
      await cas.put(hash, bytes)
      await fn(cas)
    } finally {
      done()
    }
  }

  test("200 whole and HEAD", () =>
    withPool(async (cas) => {
      const r = (await get(cas, url))!
      expect(r.status).toBe(200)
      full(r)
      expect(r.headers.get("content-length")).toBe("4096")
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes)
      const h = (await get(cas, url, { method: "HEAD" }))!
      expect(h.status).toBe(200)
      full(h)
      expect(h.headers.get("content-length")).toBe("4096")
      expect((await h.arrayBuffer()).byteLength).toBe(0)
    }))

  test("206 for a range and a suffix, 416 past the end", () =>
    withPool(async (cas) => {
      const r = (await get(cas, url, { headers: { Range: "bytes=0-1023" } }))!
      expect(r.status).toBe(206)
      full(r)
      expect(r.headers.get("content-range")).toBe("bytes 0-1023/4096")
      expect(r.headers.get("content-length")).toBe("1024")
      expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes.subarray(0, 1024))
      const s = (await get(cas, url, { headers: { Range: "bytes=-100" } }))!
      expect(s.status).toBe(206)
      expect(s.headers.get("content-range")).toBe("bytes 3996-4095/4096")
      expect(new Uint8Array(await s.arrayBuffer())).toEqual(bytes.subarray(3996))
      const h = (await get(cas, url, { method: "HEAD", headers: { Range: "bytes=10-19" } }))!
      expect([h.status, h.headers.get("content-length")]).toEqual([206, "10"])
      const u = (await get(cas, url, { headers: { Range: "bytes=4096-" } }))!
      expect(u.status).toBe(416)
      inert(u)
      expect(u.headers.get("content-range")).toBe("bytes */4096")
    }))

  test("304 when If-None-Match carries the ETag", () =>
    withPool(async (cas) => {
      const r = (await get(cas, url, { headers: { "If-None-Match": `W/"x", "${hash}"` } }))!
      expect(r.status).toBe(304)
      inert(r)
      expect(r.headers.get("etag")).toBe(`"${hash}"`)
      expect((await get(cas, url, { headers: { "If-None-Match": '"other"' } }))!.status).toBe(200)
    }))

  test("304 checks existence without reading body bytes, and direct Range uses a single read", () =>
    withPool(async (cas) => {
      let hasCalls = 0
      let readCalls = 0
      const spy: MediaCas = {
        has: async (h) => {
          hasCalls++
          return cas.has(h)
        },
        put: (h, b) => cas.put(h, b),
        read: async (h, range) => {
          readCalls++
          return cas.read(h, range)
        },
        deleteMany: (hs) => cas.deleteMany(hs),
      }
      const notMod = (await get(spy, url, { headers: { "If-None-Match": `"${hash}"` } }))!
      expect(notMod.status).toBe(304)
      expect(hasCalls).toBe(1)
      expect(readCalls).toBe(0)

      // Matching ETag for a missing object still returns 404 without calling read.
      const missingNotMod = (await get(spy, mediaUrl(other, "png"), {
        headers: { "If-None-Match": `"${other}"` },
      }))!
      expect(missingNotMod.status).toBe(404)
      expect(hasCalls).toBe(2)
      expect(readCalls).toBe(0)

      // Explicit byte span performs exactly one cas.read.
      const span = (await get(spy, url, { headers: { Range: "bytes=16-63" } }))!
      expect(span.status).toBe(206)
      expect(span.headers.get("content-range")).toBe("bytes 16-63/4096")
      expect(new Uint8Array(await span.arrayBuffer())).toEqual(bytes.subarray(16, 64))
      expect(readCalls).toBe(1)

      // Open-ended byte span performs exactly one cas.read.
      readCalls = 0
      const tail = (await get(spy, url, { headers: { Range: "bytes=4000-" } }))!
      expect(tail.status).toBe(206)
      expect(tail.headers.get("content-range")).toBe("bytes 4000-4095/4096")
      expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.subarray(4000))
      expect(readCalls).toBe(1)

      // Unsatisfiable explicit range performs exactly one cas.read and returns 416.
      readCalls = 0
      const oob = (await get(spy, url, { headers: { Range: "bytes=4096-" } }))!
      expect(oob.status).toBe(416)
      expect(oob.headers.get("content-range")).toBe("bytes */4096")
      expect(readCalls).toBe(1)

      // Malformed range falls back to a full 200 in a single cas.read.
      readCalls = 0
      const malformed = (await get(spy, url, { headers: { Range: "bytes=9-0" } }))!
      expect(malformed.status).toBe(200)
      expect(new Uint8Array(await malformed.arrayBuffer())).toEqual(bytes)
      expect(readCalls).toBe(1)
    }))

  test("404s, 405, and other paths left alone", () =>
    withPool(async (cas) => {
      const svg = (await get(cas, mediaUrl(hash, "svg")))!
      expect(svg.status).toBe(404)
      inert(svg)
      expect((await get(cas, mediaUrl(hash, "jpeg")))!.status).toBe(404)
      const unknown = (await get(cas, mediaUrl(other, "png")))!
      expect(unknown.status).toBe(404)
      inert(unknown)
      expect(await get(cas, "/api/cards")).toBeUndefined()
      expect(await get(cas, `/__media/${hash.slice(1)}.png`)).toBeUndefined()
      expect(await get(cas, `/__media/${hash}.png/x`)).toBeUndefined()
      const post = (await get(cas, url, { method: "POST", body: "x" }))!
      expect(post.status).toBe(405)
      expect(post.headers.get("allow")).toBe("GET, HEAD")
    }))
})
