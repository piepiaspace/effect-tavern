// Library queries shared with the read-only doctor command.
import { run, type Step } from "./sqlite-batch.ts"

export type Row = Record<string, unknown>
export const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)

// A row of `story` is a conversation (runtime library.ts `StoredConversation`): `kind` says a story of a card or a free
// chat, and every read of one kind names it, so a chat's id never opens as a story nor a story's as a chat.
export const STORY_ROW =
  "select s.id, s.card, s.persona, s.pack, s.yields, s.policy, s.media_agents, s.title, c.title as cardTitle from story s left join card c on c.id = s.card where s.id = ? and s.kind = 'story'"
const STORY_LIST_COLS =
  "select s.id, s.card, s.title, s.starred, s.persona, s.pack, s.policy, s.media_agents, s.updated, s.turns, s.last_input as last from story s where s.kind = 'story'"
/** All stories in display order (uses `story_kind_updated`). */
export const STORY_LIST = `${STORY_LIST_COLS} order by s.updated desc, s.id desc`
/** One card's stories in display order (uses `story_card_updated`). */
export const STORY_LIST_BY_CARD = `${STORY_LIST_COLS} and s.card = ? order by s.updated desc, s.id desc`
/** One story row by primary key (uses `story` PK). */
export const STORY_LIST_BY_ID = `${STORY_LIST_COLS} and s.id = ?`
/** One story row constrained to a card (uses `story` PK). */
export const STORY_LIST_BY_CARD_AND_ID = `${STORY_LIST_COLS} and s.id = ? and s.card = ?`
const CHAT_LIST_COLS =
  "select s.id, s.title, s.starred, s.chat, s.updated, s.turns, s.last_input as last, s.first_input as first, json_extract(s.chat_grant, '$.conversationId') as grantStory, json_extract(s.chat_grant, '$.nodeId') as grantNode from story s where s.kind = 'chat'"
/** All free chats in display order (uses `story_kind_updated`). */
export const CHAT_LIST = `${CHAT_LIST_COLS} order by s.updated desc, s.id desc`
/** One free chat's row by primary key. */
export const CHAT_LIST_BY_ID = `${CHAT_LIST_COLS} and s.id = ?`
/** Whether a row is the free chat bound to one failed call: the conversation (?1), the node (?2), the call's sequence
 *  number (?3, -1 for none). */
export const BOUND_TO = `kind = 'chat' and json_extract(chat_grant, '$.conversationId') = ?1
  and json_extract(chat_grant, '$.nodeId') = ?2 and coalesce(json_extract(chat_grant, '$.callSeq'), -1) = ?3`
/** The newest free chat bound to one failed call (`BOUND_TO`). */
export const CHAT_LIST_BOUND = `${CHAT_LIST_COLS} and s.id = (select max(id) from story where ${BOUND_TO})`
/** The free chat a batch has just created (sqlite-refs.ts `NEW_CHAT`). */
export const CHAT_LIST_NEWEST = `${CHAT_LIST_COLS} and s.id = (select max(id) from story)`

const unreferenced = (...tables: string[]) =>
  tables.map((t) => `not exists (select 1 from ${t} where hash = blob.hash)`).join(" and ")
/** What kept a blob before v28 gave notes their own edge: the migrations below it, and the doctor on such a file. */
export const unreachableBeforeNotes = unreferenced("checkpoint", "call_ref")
/** What kept a blob before v35 gave a chat's large tool outputs and system prompts their edge (`tool_ref`). */
export const unreachableBeforeToolRefs = `${unreachableBeforeNotes} and not exists (select 1 from note_ref where hash = blob.hash)`
export const unreachableBeforeWrites = `${unreachableBeforeToolRefs} and not exists (select 1 from tool_ref where hash = blob.hash)`
/** What keeps a blob: a checkpoint, a call, a note, a chat node, a receipt's before or after, a card draft (sqlite-writes.ts). */
export const unreachableBeforeAnchors = `${unreachableBeforeWrites}
  and not exists (select 1 from mutation_receipt where before_hash = blob.hash)
  and not exists (select 1 from mutation_receipt where after_hash = blob.hash)
  and not exists (select 1 from card_draft where hash = blob.hash)`

/** What kept a blob before v46 gave attachments their edge: v44's step, and the doctor on such a file. */
export const unreachableBeforeAttachments = `${unreferenced("anchor", "call_ref", "note_ref", "tool_ref")}
 and not exists (select 1 from mutation_receipt where before_hash=blob.hash)
 and not exists (select 1 from mutation_receipt where after_hash=blob.hash)
 and not exists (select 1 from card_draft where base_hash=blob.hash)
 and not exists (select 1 from card_draft where head_hash=blob.hash)
 and not exists (select 1 from card_draft_step where hash=blob.hash)`
/** The edges as v47 left them, used when migrating card revisions and retiring routing receipts. */
export const unreachableV47 = `${unreachableBeforeAttachments} and ${unreferenced("attachment_ref")}`
/** What keeps a blob: an anchor, a call, a note, a chat's output, an attachment, a receipt, a card draft.
 *  A migration adding a new edge must also refresh the agent_receipt_removed trigger. */
export const unreachable = unreachableV47

export const draftHashes = (where: string) => `select head_hash from card_draft where ${where}
 union select base_hash from card_draft where base_hash is not null and ${where}
 union select hash from card_draft_step where draft in (select id from card_draft where ${where})`
export function gcSteps(pages = 64, unreachable_ = unreachable): Step[] {
  const steps: Step[] = [run(`delete from blob where ${unreachable_}`)]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}

export function gcHashesSteps(hashes: readonly string[], pages = 64): Step[] {
  if (!hashes.length) return []
  const steps: Step[] = [
    run(`delete from blob where hash in (select value from json_each(?)) and ${unreachable}`, JSON.stringify(hashes)),
  ]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}

/** Collect candidate blob hashes into a connection-local temp table inside the caller's single write `batch()` before
 *  deleting the entity that referenced them, then probe only those candidates against `blob` PK + full reachability. */
export const gcCollectSteps = (collectors: readonly Step[]): Step[] => [
  { mode: "exec", sql: "create temp table if not exists _gc_cand(hash text primary key)" },
  run("delete from temp._gc_cand"),
  ...collectors,
]

export const gcFinishSteps = (pages = 64, unreachable_ = unreachable): Step[] => {
  const steps: Step[] = [
    run(`delete from blob where hash in (select hash from temp._gc_cand) and ${unreachable_}`),
    run("delete from temp._gc_cand"),
  ]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}

export const gcCheckpointCollector = (kind: string, id: string): Step =>
  run("insert or ignore into temp._gc_cand(hash) select hash from anchor where kind=?1 and entity_id=?2", kind, id)

export const gcTargetCollector = (kind: string, id: string): Step =>
  run(
    kind === "card"
      ? `insert or ignore into temp._gc_cand(hash)
         select before_hash from mutation_receipt where target_kind=?1 and target_id=?2
         union select after_hash from mutation_receipt where target_kind=?1 and target_id=?2
         union ${draftHashes("base_card=?2")}`
      : `insert or ignore into temp._gc_cand(hash)
         select before_hash from mutation_receipt where target_kind=?1 and target_id=?2
         union select after_hash from mutation_receipt where target_kind=?1 and target_id=?2`,
    kind,
    id,
  )

export const gcStoryCollector = (story: number): Step =>
  run(
    `insert or ignore into temp._gc_cand(hash)
     select r.hash from call c join call_ref r on r.seq=c.seq where c.story=?1
     union select hash from note_ref where story=?1
     union select hash from tool_ref where story=?1
     union select hash from attachment_ref where story=?1
     union ${draftHashes("conversation=?1")}`,
    story,
  )

export const gcStoriesCollector = (idsJson: string, kind: "story" | "chat", card: string | null): Step =>
  run(
    `with doomed(id) as (
       select id from story where id in (select value from json_each(?1)) and kind=?2 and (?3 is null or card=?3)
     )
     insert or ignore into temp._gc_cand(hash)
     select r.hash from call c join call_ref r on r.seq=c.seq where c.story in (select id from doomed)
     union select hash from note_ref where story in (select id from doomed)
     union select hash from tool_ref where story in (select id from doomed)
     union select hash from attachment_ref where story in (select id from doomed)
     union ${draftHashes("conversation in (select id from doomed)")}`,
    idsJson,
    kind,
    card,
  )

export const gcCardStoriesCollector = (card: string): Step =>
  run(
    `with doomed(id) as (select id from story where card=?1)
     insert or ignore into temp._gc_cand(hash)
     select r.hash from call c join call_ref r on r.seq=c.seq where c.story in (select id from doomed)
     union select hash from note_ref where story in (select id from doomed)
     union select hash from tool_ref where story in (select id from doomed)
     union select hash from attachment_ref where story in (select id from doomed)
     union ${draftHashes("conversation in (select id from doomed)")}`,
    card,
  )
