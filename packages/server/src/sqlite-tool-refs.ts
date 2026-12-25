// A free chat's blobs (#352): a tool's output past the inline ceiling and a system prompt past the preview, kept whole
// in the shared `blob` table, and the edges from a node to the hashes it names (runtime chat.ts `chatTurnBlobHashes`).
// The same shape as a story's notes (sqlite-notes.ts): an edge goes with its node, a body with the last edge to it
// (sqlite-queries.ts `unreachable`), and a body lands only in the write of a node that names it.
import { chatTurnBlobHashes, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"

/** v35 */
export const TOOL_REF_SQL = `create table if not exists tool_ref(story integer not null, node integer not null,
  hash text not null references blob(hash) on delete restrict, primary key (story, node, hash),
  foreign key (story, node) references node(story, id) on delete cascade);
  create index if not exists tool_ref_hash on tool_ref(hash)`

/** The chat a batch has just created, before its id is known: the newest row (ids only grow). */
export const NEW_CHAT = "new"

/** The bodies a change files, then each landed node's edges as they stand now: after the nodes' own rows. `story` is
 *  the chat's id, or `NEW_CHAT` for the one created earlier in the same batch. */
export const toolRefSteps = (
  story: StoryId | typeof NEW_CHAT,
  landed: readonly ChatTurn[],
  bodies: ReadonlyMap<ObjectId, string> = new Map(),
): Step[] => {
  const at = story === NEW_CHAT ? "(select max(id) from story)" : "?"
  const id = story === NEW_CHAT ? [] : [story]
  const referenced = new Set<ObjectId>()
  const edges: Step[] = []
  for (const node of landed) {
    const hashes = [...new Set(chatTurnBlobHashes(node))]
    if (!hashes.length) {
      edges.push(run(`delete from tool_ref where story=${at} and node=?`, ...id, node.id))
      continue
    }
    for (const h of hashes) referenced.add(h)
    const named = JSON.stringify(hashes)
    edges.push(
      run(
        `delete from tool_ref where story=${at} and node=? and hash not in (select value from json_each(?))`,
        ...id,
        node.id,
        named,
      ),
      run(
        `insert or ignore into tool_ref(story,node,hash) select ${at},?,value from json_each(?)`,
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

/** Whether this chat's own nodes name `hash` (PK index lookup on `tool_ref`, never reads the blob body). */
export const hasToolBlob = (db: Database, story: StoryId, hash: ObjectId): boolean =>
  db.query("select 1 from tool_ref where story = ?1 and hash = ?2 limit 1").get(story, hash) !== null

/** Bodies by hash, of this chat's own blobs (tool outputs, system prompts, and attachments): the blob is shared, the reading is not. */
export const readToolBlobs = (
  db: Database,
  story: StoryId,
  hashes: readonly ObjectId[],
): ReadonlyMap<ObjectId, string> => {
  if (!hashes.length) return new Map()
  const rows = db
    .query(
      `select hash, body from blob where hash in (select value from json_each(?2))
       and (
         exists (select 1 from tool_ref r where r.hash = blob.hash and r.story = ?1)
         or exists (select 1 from attachment_ref r where r.hash = blob.hash and r.story = ?1)
       )`,
    )
    .all(story, JSON.stringify(hashes)) as { hash: ObjectId; body: string }[]
  return new Map(rows.map((r) => [r.hash, r.body]))
}
