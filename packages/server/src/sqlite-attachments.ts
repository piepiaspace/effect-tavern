// Externalized text attachments in the shared CAS `blob` table (`attachment_ref`, v46): an attachment's full text lands
// in `blob` in the same transaction as the node that references it, while `node.json` keeps only `{ name, mediaType,
// hash, byteLen, preview }`. Deleting a node, conversation or single attachment deletes its `attachment_ref` row so
// `unreachable` GC reclaims the `blob` immediately when the last reference disappears.
import type { ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Noded } from "@effect-tavern/runtime/src/log.ts"
import {
  attachmentHashes,
  attachmentPreview,
  utf8Bytes,
  type TextAttachment,
  type TurnInput,
} from "@effect-tavern/runtime/src/prompt-input.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"
import { NEW_CHAT } from "./sqlite-tool-refs.ts"

/** v46 */
export const ATTACHMENT_REF_SQL = `create table if not exists attachment_ref(
  story integer not null,
  node integer not null,
  hash text not null references blob(hash) on delete restrict,
  primary key (story, node, hash),
  foreign key (story, node) references node(story, id) on delete cascade
);
create index if not exists attachment_ref_hash on attachment_ref(hash)`

type InputBearing = { readonly input?: TurnInput }

/** Strip inline `text` from a node's `input.attachments` into `bodies`, leaving lightweight CAS headers on the node. */
export const externalizeNodeAttachments = <T extends Noded>(
  node: T,
  bodies: Map<ObjectId, string>,
): { readonly stored: T; readonly hashes: ObjectId[] } => {
  const input = (node as InputBearing).input
  if (!input?.attachments?.length) return { stored: node, hashes: [] }
  let changed = false
  const nextAttachments: TextAttachment[] = []
  const hashes: ObjectId[] = []
  for (const a of input.attachments) {
    if (a.text !== undefined) {
      const hash = a.hash ?? hashUtf8(a.text)
      const byteLen = a.byteLen ?? utf8Bytes(a.text)
      const preview = a.preview ?? attachmentPreview(a.text)
      bodies.set(hash, a.text)
      hashes.push(hash)
      nextAttachments.push({ name: a.name, mediaType: a.mediaType, hash, byteLen, preview })
      changed = true
    } else if (a.hash) {
      hashes.push(a.hash)
      nextAttachments.push(a)
    }
  }
  const stored = changed ? ({ ...node, input: { ...input, attachments: nextAttachments } } as T) : node
  return { stored, hashes }
}

/** Write attachment blobs and sync `attachment_ref` edges for `landed` nodes, after the nodes' own rows. */
export const attachmentRefSteps = (
  story: StoryId | typeof NEW_CHAT,
  landed: readonly Noded[],
  bodies: ReadonlyMap<ObjectId, string> = new Map(),
): Step[] => {
  const at = story === NEW_CHAT ? "(select max(id) from story)" : "?"
  const id = story === NEW_CHAT ? [] : [story]
  const referenced = new Set<ObjectId>()
  const edges: Step[] = []
  for (const node of landed) {
    const hashes = [...new Set(attachmentHashes((node as InputBearing).input))]
    if (!hashes.length) {
      edges.push(run(`delete from attachment_ref where story=${at} and node=?`, ...id, node.id))
      continue
    }
    for (const h of hashes) referenced.add(h)
    const named = JSON.stringify(hashes)
    edges.push(
      run(
        `delete from attachment_ref where story=${at} and node=? and hash not in (select value from json_each(?))`,
        ...id,
        node.id,
        named,
      ),
      run(
        `insert or ignore into attachment_ref(story,node,hash) select ${at},?,value from json_each(?)`,
        ...id,
        node.id,
        named,
      ),
    )
  }
  const now = Date.now()
  const blobs: Step[] = []
  for (const [hash, body] of bodies) {
    if (!referenced.has(hash)) continue
    blobs.push(
      run(
        `insert or ignore into blob(hash,encoding,body,byte_len,created_at)
         values(?1,'utf8',?2,length(cast(?2 as blob)),?3)`,
        hash,
        body,
        now,
      ),
    )
  }
  return [...blobs, ...edges]
}

/** Whether `story` (of the expected `kind`) references attachment `hash`. */
export const hasAttachmentBlob = (db: Database, kind: "story" | "chat", story: StoryId, hash: ObjectId): boolean =>
  db
    .query(
      `select 1 from attachment_ref r join story s on s.id = r.story
       where r.story = ?1 and r.hash = ?2 and s.kind = ?3 limit 1`,
    )
    .get(story, hash, kind) !== null

/** Read one attachment body scoped to `story` and `kind`. */
export const readAttachmentBlob = (
  db: Database,
  kind: "story" | "chat",
  story: StoryId,
  hash: ObjectId,
): string | undefined => {
  const row = db
    .query(
      `select b.body from blob b
       where b.hash = ?2
         and exists (
           select 1 from attachment_ref r join story s on s.id = r.story
           where r.story = ?1 and r.hash = b.hash and s.kind = ?3
         )`,
    )
    .get(story, hash, kind) as { body: string } | null
  return row?.body
}

/** Batch-read attachment bodies scoped to `story`. */
export const readAttachmentBodies = (
  db: Database,
  story: StoryId,
  hashes: readonly ObjectId[],
): ReadonlyMap<ObjectId, string> => {
  if (!hashes.length) return new Map()
  const rows = db
    .query(
      `select hash, body from blob where hash in (select value from json_each(?2))
       and exists (select 1 from attachment_ref r where r.hash = blob.hash and r.story = ?1)`,
    )
    .all(story, JSON.stringify(hashes)) as { hash: ObjectId; body: string }[]
  return new Map(rows.map((r) => [r.hash, r.body]))
}

const rewriteInputHeaders = (
  raw: unknown,
  onBody?: (hash: ObjectId, body: string, byteLen: number) => void,
): { readonly changed: boolean; readonly value: unknown } => {
  if (!raw || typeof raw !== "object") return { changed: false, value: raw }
  const input = raw as { attachments?: TextAttachment[] }
  if (!Array.isArray(input.attachments) || !input.attachments.length) return { changed: false, value: raw }
  let changed = false
  const next = input.attachments.map((a) => {
    if (a.text === undefined) return a
    changed = true
    const hash = a.hash ?? hashUtf8(a.text)
    const byteLen = a.byteLen ?? utf8Bytes(a.text)
    const preview = a.preview ?? attachmentPreview(a.text)
    onBody?.(hash, a.text, byteLen)
    return { name: a.name, mediaType: a.mediaType, hash, byteLen, preview }
  })
  return changed ? { changed: true, value: { ...input, attachments: next } } : { changed: false, value: raw }
}

/** v45 -> v46: create `attachment_ref`, move any inline `input.attachments[].text` into `blob` + `attachment_ref`,
 *  and rewrite `node.json`, `story.last_input`, and `story.first_input` to lightweight CAS headers in a fixed number
 *  of statements (/__db bridge safe, no `batch()`). */
export const migrateAttachments = (db: Database): void => {
  db.exec(ATTACHMENT_REF_SQL)
  const nodeRows = db
    .query(
      `select story, id, json from node
       where json_type(json, '$.input.attachments') = 'array'
         and json_array_length(json, '$.input.attachments') > 0`,
    )
    .all() as { story: number; id: number; json: string }[]
  const storyRows = db
    .query(
      `select id, last_input, first_input from story
       where (last_input is not null and json_type(last_input, '$.attachments') = 'array')
          or (first_input is not null and json_type(first_input, '$.attachments') = 'array')`,
    )
    .all() as { id: number; last_input: string | null; first_input: string | null }[]

  const blobs = new Map<string, { hash: string; body: string; byteLen: number }>()
  const refs: { story: number; node: number; hash: string }[] = []
  const updatedNodes: { story: number; id: number; json: string }[] = []
  const nodeSummaryByStory = new Map<string, TextAttachment>()

  for (const r of nodeRows) {
    const parsed = JSON.parse(r.json) as { input?: TurnInput }
    const seen = new Set<string>()
    const { changed, value } = rewriteInputHeaders(parsed.input, (hash, body, byteLen) => {
      if (!blobs.has(hash)) blobs.set(hash, { hash, body, byteLen })
      if (!seen.has(hash)) {
        seen.add(hash)
        refs.push({ story: r.story, node: r.id, hash })
      }
    })
    if (changed) {
      const nextInput = value as TurnInput
      for (const a of nextInput.attachments ?? []) {
        if (a.hash && a.preview !== undefined) nodeSummaryByStory.set(`${r.story}:${a.name}:${a.preview}`, a)
      }
      updatedNodes.push({ story: r.story, id: r.id, json: JSON.stringify({ ...parsed, input: nextInput }) })
    } else {
      for (const h of attachmentHashes(parsed.input)) {
        if (!seen.has(h)) {
          seen.add(h)
          refs.push({ story: r.story, node: r.id, hash: h })
        }
      }
    }
  }

  const updatedStories: { id: number; last_input: string | null; first_input: string | null }[] = []
  const rewriteSummaryCol = (storyId: number, raw: string | null): { changed: boolean; text: string | null } => {
    if (!raw) return { changed: false, text: raw }
    const parsed = JSON.parse(raw) as TurnInput
    if (!Array.isArray(parsed.attachments) || !parsed.attachments.length) return { changed: false, text: raw }
    let changed = false
    const next = parsed.attachments.map((a) => {
      if (a.text === undefined) return a
      changed = true
      const matched = nodeSummaryByStory.get(`${storyId}:${a.name}:${attachmentPreview(a.text)}`)
      if (matched) return matched
      const hash = a.hash ?? hashUtf8(a.text)
      const byteLen = a.byteLen ?? utf8Bytes(a.text)
      const preview = a.preview ?? attachmentPreview(a.text)
      return { name: a.name, mediaType: a.mediaType, hash, byteLen, preview }
    })
    return changed
      ? { changed: true, text: JSON.stringify({ ...parsed, attachments: next }) }
      : { changed: false, text: raw }
  }
  for (const s of storyRows) {
    const last = rewriteSummaryCol(s.id, s.last_input)
    const first = rewriteSummaryCol(s.id, s.first_input)
    if (last.changed || first.changed) {
      updatedStories.push({ id: s.id, last_input: last.text, first_input: first.text })
    }
  }

  const now = Date.now()
  db.query(
    `insert or ignore into blob(hash,encoding,body,byte_len,created_at)
     select json_extract(value,'$.hash'),'utf8',json_extract(value,'$.body'),json_extract(value,'$.byteLen'),?2
     from json_each(?1)`,
  ).run(JSON.stringify([...blobs.values()]), now)
  db.query(
    `insert or ignore into attachment_ref(story,node,hash)
     select json_extract(value,'$.story'),json_extract(value,'$.node'),json_extract(value,'$.hash')
     from json_each(?1)`,
  ).run(JSON.stringify(refs))
  db.query(
    `update node set json = json_extract(j.value, '$.json')
     from json_each(?1) j
     where node.story = json_extract(j.value, '$.story') and node.id = json_extract(j.value, '$.id')`,
  ).run(JSON.stringify(updatedNodes))
  db.query(
    `update story set last_input = json_extract(j.value, '$.last_input'), first_input = json_extract(j.value, '$.first_input')
     from json_each(?1) j
     where story.id = json_extract(j.value, '$.id')`,
  ).run(JSON.stringify(updatedStories))
}
