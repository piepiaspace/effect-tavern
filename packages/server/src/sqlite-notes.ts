// The notes' side of a story's write (#332): bodies as shared blobs, and the edges from a node to those it names. An edge
// goes with its node; a body goes when the last edge to it does (sqlite-queries.ts `unreachable`).
import {
  turnNoteHashes,
  type NoteDeltaOp,
  type NoteRecallSnapshot,
} from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Noded } from "@effect-tavern/runtime/src/log.ts"
import type { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"

/** v28 */
export const NOTE_REF_SQL = `create table if not exists note_ref(story integer not null, node integer not null,
  hash text not null references blob(hash) on delete restrict, primary key (story, node, hash),
  foreign key (story, node) references node(story, id) on delete cascade);
  create index if not exists note_ref_hash on note_ref(hash)`

type NoteBearing = {
  readonly noteOps?: readonly NoteDeltaOp[]
  readonly recalledNotes?: readonly NoteRecallSnapshot[]
}

/** The bodies a change files, then each landed node's edges as they stand now: after the nodes' own rows. */
export const noteSteps = (
  story: StoryId,
  landed: readonly Noded[],
  bodies: ReadonlyMap<ObjectId, string> = new Map(),
): Step[] => {
  const referenced = new Set<ObjectId>()
  const edgeSteps: Step[] = []
  for (const node of landed) {
    const hashes = turnNoteHashes(node as NoteBearing)
    if (!hashes.length) {
      edgeSteps.push(run("delete from note_ref where story=? and node=?", story, node.id))
      continue
    }
    for (const h of hashes) referenced.add(h)
    const named = JSON.stringify(hashes)
    edgeSteps.push(
      run(
        "delete from note_ref where story=? and node=? and hash not in (select value from json_each(?))",
        story,
        node.id,
        named,
      ),
      run("insert or ignore into note_ref(story,node,hash) select ?,?,value from json_each(?)", story, node.id, named),
    )
  }
  const now = Date.now()
  const blobSteps: Step[] = []
  for (const [hash, body] of bodies) {
    if (!referenced.has(hash)) continue
    blobSteps.push(
      run(
        `insert or ignore into blob(hash,encoding,body,byte_len,created_at)
         values(?1,'utf8',?2,length(cast(?2 as blob)),?3)`,
        hash,
        body,
        now,
      ),
    )
  }
  return [...blobSteps, ...edgeSteps]
}

/** The blobs a write may let go of, read before it: all a dropped node names, and what a rewritten node named (its
 *  calls' objects, a story's notes, a chat's blobs: sqlite-tool-refs.ts). */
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

/** Bodies by hash, of this story's own notes only: the blob is shared, the reading is not. */
export const readNoteBodies = (
  db: Database,
  story: StoryId,
  hashes: readonly ObjectId[],
): ReadonlyMap<ObjectId, string> => {
  if (!hashes.length) return new Map()
  const rows = db
    .query(
      `select hash, body from blob where hash in (select value from json_each(?2))
       and exists (select 1 from note_ref r where r.hash = blob.hash and r.story = ?1)`,
    )
    .all(story, JSON.stringify(hashes)) as { hash: ObjectId; body: string }[]
  return new Map(rows.map((r) => [r.hash, r.body]))
}
