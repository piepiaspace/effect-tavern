// The media pool as a directory: <root>/sha256/<ab>/<hash>, one immutable file per object. A put lands in a temp file
// beside its target and is renamed over it, so a reader never sees half an object and a crash leaves only a temp file.
// Bun/Node only; the browser bundle never reaches it.
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { assertHash, type MediaCas } from "./media-cas.ts"

const HASH = /^[0-9a-f]{64}$/
const checked = (hash: string): ObjectId => {
  if (!HASH.test(hash)) throw new Error(`not a media hash: ${JSON.stringify(hash)}`)
  return ObjectId.make(hash)
}
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT"

let counter = 0

export const fsMediaCas = (root: string): MediaCas => {
  const dirOf = (hash: ObjectId) => join(root, "sha256", hash.slice(0, 2))
  const pathOf = (hash: ObjectId) => join(dirOf(hash), hash)
  const sizeOf = async (hash: ObjectId): Promise<number | undefined> => {
    try {
      const s = await stat(pathOf(checked(hash)))
      return s.isFile() ? s.size : undefined
    } catch (e) {
      if (isMissing(e)) return undefined
      throw e
    }
  }
  return {
    has: async (hash) => (await sizeOf(hash)) !== undefined,
    put: async (hash, bytes) => {
      checked(hash)
      assertHash(hash, bytes)
      if ((await sizeOf(hash)) !== undefined) return
      const dir = dirOf(hash)
      await mkdir(dir, { recursive: true })
      const temp = join(dir, `${hash}.tmp.${process.pid}.${++counter}`)
      try {
        await writeFile(temp, bytes, { flag: "wx" })
        await rename(temp, pathOf(hash))
      } catch (e) {
        await unlink(temp).catch(() => {})
        throw e
      }
    },
    read: async (hash, range) => {
      const total = await sizeOf(hash)
      if (total === undefined) return undefined
      const start = range?.start ?? 0
      const end = Math.min(range?.end ?? total - 1, total - 1)
      // Bun.file slices lazily: the response streams from disk, nothing is buffered whole.
      return { body: Bun.file(pathOf(hash)).slice(start, end + 1), totalBytes: total, start, end }
    },
    deleteMany: async (hashes) => {
      for (const hash of hashes)
        await unlink(pathOf(checked(hash))).catch((e) => {
          if (!isMissing(e)) throw e
        })
    },
  }
}
