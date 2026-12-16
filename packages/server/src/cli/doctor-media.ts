// `tavern doctor`'s line on cards' own files (#265).
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { mb } from "../term/codes.ts"
import type { Lang } from "../term/index.ts"
import type { Finding } from "./doctor.ts"
import { words } from "./words.ts"

/** Cards' own files (#265): the pool under `<data>/cas/sha256` against the library's `media_blob` rows, read only. A
 *  row without its file is a card that cannot show it (✗); a file without a row is one a failed install or a crash left
 *  (!). No check at all on an install whose cards carry no files. */
export const mediaCheck = (data: string, lang: Lang): Finding | undefined => {
  const w = words[lang].doctor
  const pool = join(data, "cas", "sha256")
  const onDisk = new Map<string, number>()
  if (existsSync(pool))
    for (const d of readdirSync(pool, { withFileTypes: true }))
      if (d.isDirectory())
        for (const f of readdirSync(join(pool, d.name), { withFileTypes: true }))
          if (f.isFile()) onDisk.set(f.name, statSync(join(pool, d.name, f.name)).size)
  const file = join(data, "tavern.db")
  let rows: { hash: string; bytes: number }[] = []
  if (existsSync(file)) {
    const db = new Database(file, { readonly: true })
    try {
      if (db.query("select 1 from sqlite_schema where type='table' and name='media_blob'").get())
        rows = db.query<{ hash: string; bytes: number }, []>("select hash, byte_len as bytes from media_blob").all()
    } finally {
      db.close()
    }
  }
  if (!rows.length && !onDisk.size) return undefined
  const known = new Set(rows.map((r) => r.hash))
  const missing = rows.filter((r) => !onDisk.has(r.hash))
  const orphans = [...onDisk].filter(([name]) => !known.has(name))
  const orphanBytes = orphans.reduce((n, [, size]) => n + size, 0)
  const facts = [
    `pool=${pool} blobs=${rows.length} files=${onDisk.size} missing=${missing.length} orphans=${orphans.length} orphan_bytes=${orphanBytes}`,
    ...missing.slice(0, 20).map((r) => `missing ${r.hash}`),
    ...orphans.slice(0, 20).map(([name]) => `orphan ${name}`),
  ].join(" ")
  if (missing.length)
    return { check: "media", mark: "fail", what: w.mediaMissing(missing.length), next: w.mediaMissingNext, facts }
  if (orphans.length)
    return {
      check: "media",
      mark: "warn",
      what: w.mediaOrphans(orphans.length, mb(orphanBytes)),
      next: w.mediaOrphansNext,
      facts,
    }
  return { check: "media", mark: "ok", what: w.media(rows.length, mb(rows.reduce((n, r) => n + r.bytes, 0))), facts }
}
