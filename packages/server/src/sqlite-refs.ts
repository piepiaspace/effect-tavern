// The texts a conversation's nodes name by hash, each once in the shared `blob` table, and the edges from a node to those
// it names: a story's notes (`note_ref`, #332), a chat's large tool outputs and long system prompts (`tool_ref`, #352),
// and the attachments of either's lines (`attachment_ref`, runtime attachment-cas.ts). A body lands only in the write of
// a node that names it, an edge goes with its node, and a body with the last edge to it (sqlite-queries.ts `unreachable`).
import {
  chatTurnAttachmentHashes,
  chatTurnBlobHashes,
  chatTurnMediaHashes,
  type ChatTurn,
} from "@effect-tavern/runtime/src/chat.ts"
import {
  turnNoteHashes,
  type NoteDeltaOp,
  type NoteRecallSnapshot,
} from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Noded } from "@effect-tavern/runtime/src/log.ts"
import { generatedHashes, type GeneratedMedia } from "@effect-tavern/runtime/src/generated-media.ts"
import { attachmentHashes, type PromptInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"

/** v28 */
export const NOTE_REF_SQL = `create table if not exists note_ref(story integer not null, node integer not null,
  hash text not null references blob(hash) on delete restrict, primary key (story, node, hash),
  foreign key (story, node) references node(story, id) on delete cascade);
  create index if not exists note_ref_hash on note_ref(hash)`
/** v35 */
export const TOOL_REF_SQL = NOTE_REF_SQL.replaceAll("note_ref", "tool_ref")
/** v46 */
export const ATTACHMENT_REF_SQL = NOTE_REF_SQL.replaceAll("note_ref", "attachment_ref")

/** One kind of edge, and the hashes a node names by it. */
export interface Ref {
  readonly table: "note_ref" | "tool_ref" | "attachment_ref"
  readonly hashes: (node: Noded) => readonly ObjectId[]
}
const ATTACHMENTS: Ref = {
  table: "attachment_ref",
  hashes: (node) => attachmentHashes((node as { readonly input?: PromptInput }).input),
}
const CHAT_ATTACHMENTS: Ref = {
  table: "attachment_ref",
  hashes: (node) => chatTurnAttachmentHashes(node as ChatTurn),
}
type NoteBearing = Noded & {
  readonly noteOps?: readonly NoteDeltaOp[]
  readonly recalledNotes?: readonly NoteRecallSnapshot[]
}
export type Kind = "story" | "chat"
/** The edges a conversation of each kind keeps. */
export const REFS: Record<Kind, readonly Ref[]> = {
  story: [{ table: "note_ref", hashes: (node) => turnNoteHashes(node as NoteBearing) }, ATTACHMENTS],
  chat: [{ table: "tool_ref", hashes: (node) => chatTurnBlobHashes(node as ChatTurn) }, CHAT_ATTACHMENTS],
}

/** The stored objects a node of each kind names, once each: what a story's companions made for a turn, what a chat's
 *  calls came back with. Read off the records that hold them, never out of a text. */
const MEDIA: Record<Kind, (node: Noded) => readonly string[]> = {
  story: (node) => generatedHashes((node as { readonly generatedMedia?: GeneratedMedia }).generatedMedia),
  chat: (node) => chatTurnMediaHashes(node as ChatTurn),
}
export const mediaNamed = (kind: Kind, node: Noded): readonly string[] => [...new Set(MEDIA[kind](node))]

/** The chat a batch has just created, before its id is known: the newest row (ids only grow). */
export const NEW_CHAT = "new"

/** The bodies a change files, then each landed node's edges as they stand now: after the nodes' own rows. A body filed
 *  again is as new as this write (`created_at`), so an old text sent again is not old (sqlite-storage.ts). */
export const refSteps = (
  kind: Kind,
  story: StoryId | typeof NEW_CHAT,
  landed: readonly Noded[],
  bodies: ReadonlyMap<ObjectId, string> = new Map(),
): Step[] => {
  const at = story === NEW_CHAT ? "(select max(id) from story)" : "?"
  const id = story === NEW_CHAT ? [] : [story]
  const named = new Set<ObjectId>()
  const edges = landed.flatMap((node) =>
    REFS[kind].flatMap(({ table, hashes }) => {
      const own = [...new Set(hashes(node))]
      if (!own.length) return [run(`delete from ${table} where story=${at} and node=?`, ...id, node.id)]
      for (const h of own) named.add(h)
      const list = JSON.stringify(own)
      return [
        run(
          `delete from ${table} where story=${at} and node=? and hash not in (select value from json_each(?))`,
          ...id,
          node.id,
          list,
        ),
        run(
          `insert or ignore into ${table}(story,node,hash) select ${at},?,value from json_each(?)`,
          ...id,
          node.id,
          list,
        ),
      ]
    }),
  )
  const now = Date.now()
  const blobs = [...bodies]
    .filter(([hash]) => named.has(hash))
    .map(([hash, body]) =>
      run(
        `insert into blob(hash,encoding,body,byte_len,created_at) values(?1,'utf8',?2,length(cast(?2 as blob)),?3)
         on conflict(hash) do update set created_at=excluded.created_at`,
        hash,
        body,
        now,
      ),
    )
  return [...blobs, ...edges]
}

/** The blobs a write may let go of, read before it: all a dropped node names, and what a rewritten node named. */
export const releasedHashes = (
  db: Database,
  story: StoryId,
  dropped: readonly NodeId[],
  landed: readonly Noded[],
): string[] => {
  const touched = landed.map((n) => n.id)
  if (!dropped.length && !touched.length) return []
  const rows = db
    .query(
      `select r.hash from call c join call_ref r on r.seq=c.seq
         where c.story=?1 and c.node in (select value from json_each(?2))
       union select hash from note_ref where story=?1 and node in (select value from json_each(?3))
       union select hash from tool_ref where story=?1 and node in (select value from json_each(?3))
       union select hash from attachment_ref where story=?1 and node in (select value from json_each(?3))`,
    )
    .all(story, JSON.stringify(dropped), JSON.stringify([...dropped, ...touched])) as { hash: string }[]
  return rows.map((r) => r.hash)
}

/** The conversation ?1 is of kind ?3, and names the hash. */
const namedBy = (kind: Kind, hash: string) =>
  `exists (select 1 from story where id = ?1 and kind = ?3) and (${REFS[kind]
    .map(({ table }) => `exists (select 1 from ${table} r where r.hash = ${hash} and r.story = ?1)`)
    .join(" or ")})`

/** Whether a node of this conversation names `hash`; its body is not read. */
export const namesBlob = (db: Database, kind: Kind, story: StoryId, hash: ObjectId): boolean =>
  db.query(`select 1 where ${namedBy(kind, "?2")}`).get(story, hash, kind) !== null

/** Bodies by hash, of those this conversation's nodes name; any other is left out: the blob is shared, the reading is
 *  not. */
export const namedBodies = (
  db: Database,
  kind: Kind,
  story: StoryId,
  hashes: readonly ObjectId[],
): ReadonlyMap<ObjectId, string> => {
  if (!hashes.length) return new Map()
  const rows = db
    .query(
      `select hash, body from blob where hash in (select value from json_each(?2)) and ${namedBy(kind, "blob.hash")}`,
    )
    .all(story, JSON.stringify(hashes), kind) as { hash: ObjectId; body: string }[]
  return new Map(rows.map((r) => [r.hash, r.body]))
}
