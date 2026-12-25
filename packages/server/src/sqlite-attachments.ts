// v46: the text of a line's attachments leaves its node for the shared blobs (runtime attachment-cas.ts, sqlite-refs.ts).
import { storedInput } from "@effect-tavern/runtime/src/attachment-cas.ts"
import type { ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import { attachmentHashes, utf8Bytes, type PromptInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Database } from "bun:sqlite"
import { ATTACHMENT_REF_SQL } from "./sqlite-refs.ts"

/** An input as v45's rows summarized it: the first 160 characters of each text. */
const summarized = (input: PromptInput) =>
  JSON.stringify({ ...input, attachments: input.attachments?.map((a) => ({ ...a, text: a.text?.slice(0, 160) })) })

/** Every node's texts at once, in a fixed number of statements: each is a crossing of the app's /__db bridge. A row's
 *  first and last input are copies of a node's, so each takes the stored form of the node it was copied from. */
export const migrateAttachments = (db: Database): void => {
  db.exec(ATTACHMENT_REF_SQL)
  const nodes = db
    .query("select story, id, json from node where json_array_length(json, '$.input.attachments') > 0")
    .all() as { story: number; id: number; json: string }[]
  const summaries = db
    .query(
      `select id, last_input as last, first_input as first from story
       where json_array_length(last_input, '$.attachments') > 0 or json_array_length(first_input, '$.attachments') > 0`,
    )
    .all() as { id: number; last: string | null; first: string | null }[]

  const bodies = new Map<ObjectId, string>()
  const copies = new Map<string, string>()
  const stored = nodes.map(({ story, id, json }) => {
    const node = JSON.parse(json) as { input: PromptInput }
    const input = storedInput(node.input, bodies)
    copies.set(`${story} ${summarized(node.input)}`, JSON.stringify(input))
    return { story, id, json: JSON.stringify({ ...node, input }), hashes: attachmentHashes(input) }
  })
  const copyOf = (story: number, raw: string | null) =>
    raw && (copies.get(`${story} ${summarized(JSON.parse(raw) as PromptInput)}`) ?? raw)

  db.query(
    `insert or ignore into blob(hash,encoding,body,byte_len,created_at)
     select value->>'hash','utf8',value->>'body',value->>'size',?2 from json_each(?1)`,
  ).run(JSON.stringify([...bodies].map(([hash, body]) => ({ hash, body, size: utf8Bytes(body) }))), Date.now())
  db.query(
    `insert or ignore into attachment_ref(story,node,hash)
     select n.value->>'story', n.value->>'id', h.value from json_each(?1) n, json_each(n.value,'$.hashes') h`,
  ).run(JSON.stringify(stored.map(({ story, id, hashes }) => ({ story, id, hashes }))))
  db.query(
    `update node set json = j.value->>'json' from json_each(?1) j
     where node.story = j.value->>'story' and node.id = j.value->>'id'`,
  ).run(JSON.stringify(stored.map(({ story, id, json }) => ({ story, id, json }))))
  db.query(
    `update story set last_input = j.value->>'last', first_input = j.value->>'first' from json_each(?1) j
     where story.id = j.value->>'id'`,
  ).run(
    JSON.stringify(summaries.map(({ id, last, first }) => ({ id, last: copyOf(id, last), first: copyOf(id, first) }))),
  )
}
