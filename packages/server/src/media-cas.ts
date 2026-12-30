// The bytes of a card's bundle files, beside the library and never in it: a content-addressed pool keyed by the SHA-256
// of the original bytes (storage.ts `hashBytes`). The library keeps the pointers (sqlite `media_blob`, `card_media`,
// `anchor_media`); this keeps the bytes, so no media byte ever crosses the app's /__db bridge. Writes come first and
// are idempotent, pointers are committed after, and what no pointer reaches is deleted last: a crash between any two
// steps leaves an orphan file at worst, never a pointer without its bytes. Each host injects its own (`tavern({ media })`):
// the server and CLI a directory (media-cas-fs.ts), the app its Go side, a test memory.
import { hashBytes, type ObjectId } from "@effect-tavern/runtime/src/storage.ts"

/** An inclusive byte range, as HTTP's `Range: bytes=start-end` names it; no `end`, to the last byte. */
export interface MediaReadRange {
  readonly start: number
  readonly end?: number
}

export interface MediaSlice {
  readonly body: Uint8Array | Blob
  readonly totalBytes: number
  readonly start: number
  /** inclusive */
  readonly end: number
}

export interface MediaCas {
  has(hash: ObjectId): Promise<boolean>
  /** Idempotent: the bytes must hash to `hash` (refused otherwise); an object already here is left as it is. */
  put(hash: ObjectId, bytes: Uint8Array): Promise<void>
  /** The whole object or a range of it; none when it is not here. A range past the end is the caller's to refuse. */
  read(hash: ObjectId, range?: MediaReadRange): Promise<MediaSlice | undefined>
  /** Deletes what no pointer reaches any more; a hash already gone is no error. */
  deleteMany(hashes: readonly ObjectId[]): Promise<void>
}

/** A slice's bytes, whole. */
export const sliceBytes = async (slice: MediaSlice): Promise<Uint8Array> =>
  slice.body instanceof Uint8Array ? slice.body : new Uint8Array(await slice.body.arrayBuffer())

export const assertHash = (hash: ObjectId, bytes: Uint8Array) => {
  const actual = hashBytes(bytes)
  if (actual !== hash) throw new Error(`media bytes hash to ${actual}, not ${hash}`)
}

export interface LeasedMediaCas extends MediaCas {
  /** Hold an in-flight lease on `hash` before Phase 1 `put`, awaiting any concurrent delete of the same hash. */
  acquire(hash: ObjectId): Promise<void>
  /** Release leases acquired for an install once Phase 2 commits or aborts. */
  release(hashes: Iterable<ObjectId>): void
  /** Takes back a `put` whose pointer never landed, by the holder of its lease and before releasing it. Left to the
   *  others where another put of the same bytes is in flight: the last to fail takes them back. */
  discard(hash: ObjectId): Promise<void>
}

/** Wraps a `MediaCas` with in-flight hash leases so a concurrent card removal / pin GC (`deleteMany`) never unlinks a
 *  blob that an in-flight `installFrom` is putting and about to commit into `card_media`. */
export const leasedMediaCas = (inner: MediaCas): LeasedMediaCas => {
  const leases = new Map<ObjectId, number>()
  const pendingDeletes = new Map<ObjectId, Promise<void>>()
  const remove = async (hashes: readonly ObjectId[]) => {
    if (!hashes.length) return
    let done!: () => void
    const p = new Promise<void>((r) => {
      done = r
    })
    for (const h of hashes) pendingDeletes.set(h, p)
    try {
      await inner.deleteMany(hashes)
    } finally {
      for (const h of hashes) if (pendingDeletes.get(h) === p) pendingDeletes.delete(h)
      done()
    }
  }
  return {
    has: (hash) => inner.has(hash),
    put: (hash, bytes) => inner.put(hash, bytes),
    read: (hash, range) => inner.read(hash, range),
    acquire: async (hash) => {
      leases.set(hash, (leases.get(hash) ?? 0) + 1)
      const deleting = pendingDeletes.get(hash)
      if (deleting) await deleting
    },
    release: (hashes) => {
      for (const h of hashes) {
        const next = (leases.get(h) ?? 0) - 1
        if (next > 0) leases.set(h, next)
        else leases.delete(h)
      }
    },
    deleteMany: (hashes) => remove(hashes.filter((h) => !leases.has(h))),
    discard: async (hash) => {
      if (leases.get(hash) === 1) await remove([hash])
    },
  }
}

/** A pool in memory: tests, and a host with no place to keep files. */
export const memoryMediaCas = (): MediaCas & { readonly size: () => number } => {
  const objects = new Map<ObjectId, Uint8Array>()
  return {
    size: () => objects.size,
    has: async (hash) => objects.has(hash),
    put: async (hash, bytes) => {
      assertHash(hash, bytes)
      if (!objects.has(hash)) objects.set(hash, bytes.slice())
    },
    read: async (hash, range) => {
      const bytes = objects.get(hash)
      if (!bytes) return undefined
      const start = range?.start ?? 0
      const end = Math.min(range?.end ?? bytes.byteLength - 1, bytes.byteLength - 1)
      return { body: bytes.subarray(start, end + 1), totalBytes: bytes.byteLength, start, end }
    },
    deleteMany: async (hashes) => {
      for (const h of hashes) objects.delete(h)
    },
  }
}
