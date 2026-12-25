// What the library takes on disk, and what the player can take back: old large attachments off their lines, and the free
// pages off the file.
import type { StorageStats } from "@effect-tavern/runtime/src/api.ts"
import { withoutAttachments } from "@effect-tavern/runtime/src/attachment-cas.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { MAX_HISTORY_ATTACHMENT_BYTES, type PromptInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Database } from "bun:sqlite"
import { batch, run } from "./sqlite-batch.ts"
import { gcSteps } from "./sqlite-queries.ts"

const DAY_MS = 86_400_000
const OLD_DAYS = 30
/** An attachment past what a request sends whole again (chat-request.ts), last sent before ?1. */
const OLD = `created_at < ?1 and byte_len > ${MAX_HISTORY_ATTACHMENT_BYTES}`

export const storageStats = (db: Database, now = Date.now()): StorageStats =>
  db
    .query(
      `select page_count * page_size as dbBytes, freelist_count * page_size as freeBytes,
         (select coalesce(sum(byte_len), 0) from media_blob) as mediaBytes, a.*
       from pragma_page_count, pragma_page_size, pragma_freelist_count, (
         select coalesce(sum(byte_len), 0) as attachmentBytes, count(*) as attachmentCount,
           coalesce(sum(byte_len) filter (where ${OLD}), 0) as oldLargeAttachmentBytes,
           count(*) filter (where ${OLD}) as oldLargeAttachmentCount
         from blob where hash in (select hash from attachment_ref)) a`,
    )
    .get(now - OLD_DAYS * DAY_MS) as StorageStats

/** Takes the large attachments last sent over `days` ago off their lines, whose words stay, and every body nothing names
 *  now, in one write. The conversations in `skip` are left alone. Answers how many went and whose they were. */
export const stripAttachments = (
  db: Database,
  { days, skip, now = Date.now() }: { days: number; skip: readonly StoryId[]; now?: number },
): { readonly stripped: number; readonly stories: readonly StoryId[] } => {
  const before = now - days * DAY_MS
  const skipped = JSON.stringify(skip)
  const old = `hash in (select hash from blob where ${OLD}) and story not in (select value from json_each(?2))`
  const nodes = db
    .query(
      `select r.story, r.id, r.hashes, node.json from (
         select story, node as id, json_group_array(hash) as hashes from attachment_ref where ${old} group by story, node
       ) r join node on node.story = r.story and node.id = r.id`,
    )
    .all(before, skipped) as { story: StoryId; id: number; hashes: string; json: string }[]
  if (!nodes.length) return { stripped: 0, stories: [] }
  const gone = new Map<StoryId, Set<string>>()
  let stripped = 0
  for (const { story, hashes } of nodes) {
    const list = JSON.parse(hashes) as string[]
    stripped += list.length
    gone.set(story, new Set([...(gone.get(story) ?? []), ...list]))
  }
  const stories = [...gone.keys()]
  const summaries = db
    .query(
      "select id, last_input as last, first_input as first from story where id in (select value from json_each(?))",
    )
    .all(JSON.stringify(stories)) as { id: StoryId; last: string | null; first: string | null }[]
  const left = (story: StoryId, input: PromptInput) =>
    withoutAttachments(input, (hash) => gone.get(story)!.has(hash)) ?? input
  const summary = (story: StoryId, raw: string | null) =>
    raw && JSON.stringify(left(story, JSON.parse(raw) as PromptInput))
  batch(db, [
    run(`delete from attachment_ref where ${old}`, before, skipped),
    run(
      `update node set json = j.value->>'json' from json_each(?1) j
       where node.story = j.value->>'story' and node.id = j.value->>'id'`,
      JSON.stringify(
        nodes.map(({ story, id, json }) => {
          const node = JSON.parse(json) as { input: PromptInput }
          return { story, id, json: JSON.stringify({ ...node, input: left(story, node.input) }) }
        }),
      ),
    ),
    run(
      `update story set last_input = j.value->>'last', first_input = j.value->>'first' from json_each(?1) j
       where story.id = j.value->>'id'`,
      JSON.stringify(
        summaries.map(({ id, last, first }) => ({ id, last: summary(id, last), first: summary(id, first) })),
      ),
    ),
    ...gcSteps(0),
  ])
  return { stripped, stories }
}

/** Gives every free page back to the disk. The pages move in place (`auto_vacuum = incremental`): a whole VACUUM copies
 *  the library, in memory on a phone. Outside any transaction: a checkpoint cannot run in one. */
export const compact = (db: Database): void => {
  db.exec("pragma incremental_vacuum")
  db.exec("pragma wal_checkpoint(truncate)")
}
