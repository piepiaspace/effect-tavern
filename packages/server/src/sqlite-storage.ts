// SQLite storage introspection and disk reclamation (works identically on bun:sqlite and MyGo's /__db bridge).
import type { StorageStats } from "@effect-tavern/runtime/src/api.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { MAX_HISTORY_ATTACHMENT_BYTES, type TurnInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Database } from "bun:sqlite"
import { batch, readBatch, rows, run } from "./sqlite-batch.ts"
import { mediaGcStep } from "./sqlite-media.ts"
import { unreachable } from "./sqlite-queries.ts"

const DAY_MS = 86_400_000
const OLD_DAYS = 30

const singleNum = (res: unknown): number => {
  const row = (res as { rows?: unknown[][] } | undefined)?.rows?.[0]
  return Number(row?.[0] ?? 0)
}

/** Read current SQLite space usage and attachment/media breakdown in one read batch. */
export const readStorageStats = (db: Database, now = Date.now()): StorageStats => {
  const cutoff = now - OLD_DAYS * DAY_MS
  const results = readBatch(db, [
    rows("pragma page_count"),
    rows("pragma page_size"),
    rows("pragma freelist_count"),
    rows(
      `select coalesce(sum(b.byte_len), 0), count(distinct b.hash)
       from blob b
       where exists (select 1 from attachment_ref r where r.hash = b.hash)`,
    ),
    rows("select coalesce(sum(byte_len), 0) from media_blob"),
    rows(
      `select coalesce(sum(b.byte_len), 0), count(distinct b.hash)
       from blob b
       where b.created_at < ?1 and b.byte_len > ?2
         and exists (select 1 from attachment_ref r where r.hash = b.hash)`,
      cutoff,
      MAX_HISTORY_ATTACHMENT_BYTES,
    ),
  ])
  const pageCount = singleNum(results[0])
  const pageSize = singleNum(results[1])
  const freelistCount = singleNum(results[2])
  const attRow = (results[3] as { rows: [number, number][] }).rows[0] ?? [0, 0]
  const mediaBytes = singleNum(results[4])
  const oldRow = (results[5] as { rows: [number, number][] }).rows[0] ?? [0, 0]
  return {
    dbBytes: pageCount * pageSize,
    freeBytes: freelistCount * pageSize,
    attachmentBytes: Number(attRow[0] ?? 0),
    attachmentCount: Number(attRow[1] ?? 0),
    mediaBytes,
    oldLargeAttachmentBytes: Number(oldRow[0] ?? 0),
    oldLargeAttachmentCount: Number(oldRow[1] ?? 0),
  }
}

const stripHashesFromInput = (raw: string | null, strip: ReadonlySet<string>): string | null => {
  if (!raw) return raw
  const input = JSON.parse(raw) as TurnInput
  if (!input.attachments?.length) return raw
  const next = input.attachments.filter((a) => !a.hash || !strip.has(a.hash))
  if (next.length === input.attachments.length) return raw
  const { attachments: _, ...rest } = input
  return JSON.stringify(next.length ? { ...rest, attachments: next } : rest)
}

/** Optionally strip large attachments older than N days, sweep orphaned blobs/media, truncate WAL and VACUUM. */
export const reclaimStorage = (
  db: Database,
  released: (result: unknown) => void,
  options: {
    readonly stripAttachmentsOlderThanDays?: number
    readonly skipStories?: ReadonlySet<StoryId>
    readonly now?: number
  } = {},
) => {
  const now = options.now ?? Date.now()
  const before = readStorageStats(db, now)
  const skip = options.skipStories ?? new Set<StoryId>()
  let strippedAttachments = 0
  const affectedStories = new Set<StoryId>()

  if (options.stripAttachmentsOlderThanDays !== undefined) {
    const cutoff = now - options.stripAttachmentsOlderThanDays * DAY_MS
    const targets = db
      .query(
        `select r.story, r.node, r.hash, n.json
         from attachment_ref r
         join blob b on b.hash = r.hash
         join node n on n.story = r.story and n.id = r.node
         where b.created_at < ?1 and b.byte_len > ?2`,
      )
      .all(cutoff, MAX_HISTORY_ATTACHMENT_BYTES) as { story: number; node: number; hash: string; json: string }[]

    const byNode = new Map<string, { story: number; node: number; json: string; hashes: Set<string> }>()
    const byStory = new Map<number, Set<string>>()
    for (const row of targets) {
      const sid = StoryId.make(row.story)
      if (skip.has(sid)) continue
      affectedStories.add(sid)
      const key = `${row.story}:${row.node}`
      let entry = byNode.get(key)
      if (!entry) {
        entry = { story: row.story, node: row.node, json: row.json, hashes: new Set() }
        byNode.set(key, entry)
      }
      entry.hashes.add(row.hash)
      let storyHashes = byStory.get(row.story)
      if (!storyHashes) {
        storyHashes = new Set()
        byStory.set(row.story, storyHashes)
      }
      storyHashes.add(row.hash)
      strippedAttachments++
    }

    if (byNode.size > 0) {
      const nodeUpdates: { story: number; node: number; json: string }[] = []
      const refDeletes: { story: number; node: number; hash: string }[] = []
      for (const entry of byNode.values()) {
        const parsed = JSON.parse(entry.json) as { input?: TurnInput }
        if (parsed.input?.attachments?.length) {
          const remaining = parsed.input.attachments.filter((a) => !a.hash || !entry.hashes.has(a.hash))
          const { attachments: _, ...restInput } = parsed.input
          const nextInput = remaining.length ? { ...restInput, attachments: remaining } : restInput
          nodeUpdates.push({
            story: entry.story,
            node: entry.node,
            json: JSON.stringify({ ...parsed, input: nextInput }),
          })
        }
        for (const hash of entry.hashes) refDeletes.push({ story: entry.story, node: entry.node, hash })
      }
      const storyIds = [...byStory.keys()]
      const storyRows = db
        .query("select id, last_input, first_input from story where id in (select value from json_each(?1))")
        .all(JSON.stringify(storyIds)) as { id: number; last_input: string | null; first_input: string | null }[]
      const storyUpdates: { id: number; last_input: string | null; first_input: string | null }[] = []
      for (const s of storyRows) {
        const strip = byStory.get(s.id)!
        const last = stripHashesFromInput(s.last_input, strip)
        const first = stripHashesFromInput(s.first_input, strip)
        if (last !== s.last_input || first !== s.first_input)
          storyUpdates.push({ id: s.id, last_input: last, first_input: first })
      }

      batch(db, [
        run(
          `delete from attachment_ref where exists (
             select 1 from json_each(?1) j
             where attachment_ref.story = json_extract(j.value, '$.story')
               and attachment_ref.node = json_extract(j.value, '$.node')
               and attachment_ref.hash = json_extract(j.value, '$.hash')
           )`,
          JSON.stringify(refDeletes),
        ),
        run(
          `update node set json = json_extract(j.value, '$.json')
           from json_each(?1) j
           where node.story = json_extract(j.value, '$.story') and node.id = json_extract(j.value, '$.node')`,
          JSON.stringify(nodeUpdates),
        ),
        ...(storyUpdates.length
          ? [
              run(
                `update story set last_input = json_extract(j.value, '$.last_input'), first_input = json_extract(j.value, '$.first_input')
                 from json_each(?1) j
                 where story.id = json_extract(j.value, '$.id')`,
                JSON.stringify(storyUpdates),
              ),
            ]
          : []),
      ])
    }
  }

  const gcResults = batch(db, [run(`delete from blob where ${unreachable}`), mediaGcStep()])
  const removedBlobs = Number((gcResults[0] as { changes?: number } | undefined)?.changes ?? 0)
  released(gcResults[1])

  // VACUUM and WAL truncation must run outside any explicit transaction.
  db.exec("pragma wal_checkpoint(truncate)")
  db.exec("vacuum")
  db.exec("pragma wal_checkpoint(truncate)")

  const stats = readStorageStats(db, now)
  const reclaimedBytes = Math.max(0, before.dbBytes - stats.dbBytes)
  return {
    strippedAttachments,
    removedBlobs,
    reclaimedBytes,
    affectedStories: [...affectedStories],
    stats,
  }
}
