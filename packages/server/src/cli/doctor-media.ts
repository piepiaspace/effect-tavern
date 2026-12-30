// `tavern doctor`'s line on the stored media: cards' own files (#265), and what outside tools made for turns and chats.
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { mb } from "../term/codes.ts"
import type { Lang } from "../term/index.ts"
import type { Finding } from "./doctor.ts"
import { words } from "./words.ts"

/** What keeps a `media_blob` row (sqlite-media.ts `GC_SQL`), by who it is kept for. `legacy`: a turn or a chat from
 *  before their records named what they show. A library of an older version lacks some. */
const HOLDERS = {
  cards: [
    { table: "card_media", hashes: "select hash from card_media" },
    { table: "anchor_media", hashes: "select hash from anchor_media" },
  ],
  stories: [{ table: "node_media", hashes: ofKind("story") }],
  chats: [{ table: "node_media", hashes: ofKind("chat") }],
  legacy: [{ table: "legacy_node_media", hashes: "select hash from legacy_node_media" }],
  running: [{ table: "media_stage", hashes: "select hash from media_stage" }],
}
function ofKind(kind: "story" | "chat") {
  return `select m.hash from node_media m join story s on s.id=m.story where s.kind='${kind}'`
}
type Holder = keyof typeof HOLDERS

/** The pool under `<data>/cas/sha256` against the library's `media_blob` rows, read only. A row without its file is a
 *  picture or a sound that cannot be shown (✗); a file without a row is one a failed install or a crash left (!). No
 *  check at all on an install that stores none. */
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
  const held = new Map<Holder, Set<string>>()
  if (existsSync(file)) {
    const db = new Database(file, { readonly: true })
    try {
      const tables = new Set(
        db
          .query<{ name: string }, []>("select name from sqlite_schema where type='table'")
          .all()
          .map((t) => t.name),
      )
      if (tables.has("media_blob"))
        rows = db.query<{ hash: string; bytes: number }, []>("select hash, byte_len as bytes from media_blob").all()
      for (const [holder, sources] of Object.entries(HOLDERS) as [Holder, (typeof HOLDERS)[Holder]][]) {
        const kept = sources.filter(({ table }) => tables.has(table))
        const hashes = kept.flatMap((k) => db.query<{ hash: string }, []>(k.hashes).all())
        held.set(holder, new Set(hashes.map((r) => r.hash)))
      }
    } finally {
      db.close()
    }
  }
  if (!rows.length && !onDisk.size) return undefined
  const known = new Set(rows.map((r) => r.hash))
  const missing = rows.filter((r) => !onDisk.has(r.hash))
  const orphans = [...onDisk].filter(([name]) => !known.has(name))
  const orphanBytes = orphans.reduce((n, [, size]) => n + size, 0)
  const holders = [...held].map(([holder, hashes]) => `${holder}=${hashes.size}`).join(" ")
  const ofCards = missing.some((r) => held.get("cards")?.has(r.hash))
  const facts = [
    `pool=${pool} ${holders} blobs=${rows.length} files=${onDisk.size} missing=${missing.length} orphans=${orphans.length} orphan_bytes=${orphanBytes}`,
    ...missing.slice(0, 20).map((r) => {
      const by = [...held].filter(([, hashes]) => hashes.has(r.hash)).map(([holder]) => holder)
      return `missing ${r.hash} (${by.join(",") || "nothing"})`
    }),
    ...orphans.slice(0, 20).map(([name]) => `orphan ${name}`),
  ].join(" ")
  if (missing.length)
    return {
      check: "media",
      mark: "fail",
      what: w.mediaMissing(missing.length),
      next: ofCards ? w.mediaMissingNext : w.mediaMadeNext,
      facts,
    }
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
