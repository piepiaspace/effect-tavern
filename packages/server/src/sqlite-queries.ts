// Library queries shared with the read-only doctor command.
import { run, type Step } from "./sqlite-batch.ts"

export type Row = Record<string, unknown>
export const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)

// A row of `story` is a conversation (runtime library.ts `StoredConversation`): `kind` says a story of a card or a free
// chat, and every read of one kind names it, so a chat's id never opens as a story nor a story's as a chat.
export const STORY_ROW =
  "select s.id, s.card, s.persona, s.pack, s.yields, s.policy, s.title, c.title as cardTitle from story s left join card c on c.id = s.card where s.id = ? and s.kind = 'story'"
const STORY_LIST_COLS =
  "select s.id, s.card, s.title, s.starred, s.persona, s.pack, s.policy, s.updated, s.turns, s.last_input as last from story s where s.kind = 'story'"
/** All stories in display order (uses `story_kind_updated`). */
export const STORY_LIST = `${STORY_LIST_COLS} order by s.updated desc, s.id desc`
/** One card's stories in display order (uses `story_card_updated`). */
export const STORY_LIST_BY_CARD = `${STORY_LIST_COLS} and s.card = ? order by s.updated desc, s.id desc`
/** One story row by primary key (uses `story` PK). */
export const STORY_LIST_BY_ID = `${STORY_LIST_COLS} and s.id = ?`
/** One story row constrained to a card (uses `story` PK). */
export const STORY_LIST_BY_CARD_AND_ID = `${STORY_LIST_COLS} and s.id = ? and s.card = ?`
const CHAT_LIST_COLS =
  "select s.id, s.title, s.starred, s.chat, s.updated, s.turns, s.last_input as last, (select json_extract(n.json, '$.input') from node n join node_text x on x.story = n.story and x.node = n.id where n.story = s.id and x.is_turn = 1 order by n.id limit 1) as first, json_extract(s.chat_grant, '$.conversationId') as grantStory, json_extract(s.chat_grant, '$.nodeId') as grantNode from story s where s.kind = 'chat'"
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
/** The free chat a batch has just created (sqlite-tool-refs.ts `NEW_CHAT`). */
export const CHAT_LIST_NEWEST = `${CHAT_LIST_COLS} and s.id = (select max(id) from story)`

/** What kept a blob before v28 gave notes their own edge: the migrations below it, and the doctor on such a file. */
export const unreachableBeforeNotes =
  "not exists (select 1 from checkpoint where hash = blob.hash) and not exists (select 1 from call_ref where hash = blob.hash)"
/** What kept a blob before v35 gave a chat's large tool outputs and system prompts their edge (`tool_ref`). */
export const unreachableBeforeToolRefs = `${unreachableBeforeNotes} and not exists (select 1 from note_ref where hash = blob.hash)`
export const unreachableBeforeWrites = `${unreachableBeforeToolRefs} and not exists (select 1 from tool_ref where hash = blob.hash)`
/** What keeps a blob: a checkpoint, a call, a note, a chat node, a receipt's before or after, a card draft (sqlite-writes.ts). */
export const unreachable = `${unreachableBeforeWrites}
  and not exists (select 1 from mutation_receipt where before_hash = blob.hash)
  and not exists (select 1 from mutation_receipt where after_hash = blob.hash)
  and not exists (select 1 from card_draft where hash = blob.hash)`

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
