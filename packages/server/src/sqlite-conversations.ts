// v35 (#352): a row of `story` is a conversation of one kind. A story stands on its card and carries its card's picks
// (persona, pack, stage policy); a free chat stands on no card and carries its run settings (`chat`, runtime chat.ts
// `ChatSettings`) and, held by the host alone, the incident it was opened on (`chat_grant`). The CHECK keeps either
// shape whole. The step that brings a v34 library here turns the stories of the built-in free-chat card (the one card
// whose origin says `builtin`, under whatever id it took) into free chats, node by node into `ChatTurn`s, and takes
// that card off the shelf; a player's own card named `_free-chat` is a card like any other and stays.
import {
  ChatTurnStatus,
  ProviderOptionsRecord,
  type ChatInput,
  type ChatTextPart,
  type ChatTurn,
} from "@effect-tavern/runtime/src/chat.ts"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { gcSteps, unreachableBeforeWrites } from "./sqlite-queries.ts"
import { extractNodeText } from "./sqlite-search.ts"
import { TOOL_REF_SQL } from "./sqlite-refs.ts"

/** The v35 `story` table shape, kept for v34 -> v35 historical upgrades before v52 rebuilds it without `yields`/`policy`. */
const storyTableSqlV35 = (name: string) => `create table if not exists ${name} (
  id integer primary key autoincrement,
  kind text not null default 'story' check (kind in ('story', 'chat')),
  card text,
  title text,
  head integer,
  next integer not null default 0,
  updated integer not null,
  starred integer not null default 0,
  persona text,
  yields integer not null default 0,
  pack text,
  turns integer not null default 0,
  last_input text,
  first_input text,
  policy text,
  chat text,
  chat_grant text,
  check (
    (kind = 'story' and card is not null and chat is null and chat_grant is null) or
    (kind = 'chat' and card is null and persona is null and yields = 0 and pack is null and policy is null
      and chat is not null)
  )
)`

/** The v52 `story` table under `name`: per-story choices live in `choices`, `yields` and `policy` are gone. */
export const storyTableSql = (name: string) => `create table if not exists ${name} (
  id integer primary key autoincrement,
  kind text not null default 'story' check (kind in ('story', 'chat')),
  card text,
  title text,
  head integer,
  next integer not null default 0,
  updated integer not null,
  starred integer not null default 0,
  persona text,
  pack text,
  choices text,
  turns integer not null default 0,
  last_input text,
  first_input text,
  chat text,
  chat_grant text,
  check (
    (kind = 'story' and card is not null and choices is not null and chat is null and chat_grant is null
      and persona is (case when json_extract(choices, '$.persona.kind') = 'persona' then json_extract(choices, '$.persona.id') else null end)) or
    (kind = 'chat' and card is null and persona is null and pack is null and choices is null and chat is not null)
  )
)`

export const STORY_INDEXES_SQL = `create index if not exists story_card_updated on story(card, updated desc, id desc)
  where kind = 'story';
create index if not exists story_kind_updated on story(kind, updated desc, id desc);
create index if not exists story_updated_id on story(updated desc, id desc);
create index if not exists story_persona on story(persona) where persona is not null;
create index if not exists story_pack on story(pack) where pack is not null`

/** A story node's input as a chat's: its line and, when it wrote one, its note (an invoke has no meaning here). */
const chatInputOf = (raw: unknown): ChatInput => {
  const input = raw && typeof raw === "object" ? (raw as { text?: unknown; note?: unknown }) : {}
  const text = typeof input.text === "string" ? input.text : ""
  return typeof input.note === "string" && input.note.length > 0 ? { text, note: input.note } : { text }
}

const isProviderOptions = Schema.is(ProviderOptionsRecord)
const isChatStatus = Schema.is(ChatTurnStatus)
/** A story node's reply as a step's parts: the text and the reasoning in their order, the reasoning with what its
 *  provider needs to take it back. */
const partsOf = (raw: unknown): ChatTextPart[] =>
  (Array.isArray(raw) ? raw : []).flatMap(
    (p: { type?: unknown; text?: unknown; providerOptions?: unknown }): ChatTextPart[] =>
      typeof p?.text !== "string"
        ? []
        : p.type === "text"
          ? [{ type: "text" as const, text: p.text }]
          : p.type === "reasoning"
            ? [
                {
                  type: "reasoning" as const,
                  text: p.text,
                  ...(isProviderOptions(p.providerOptions) && { providerOptions: p.providerOptions }),
                },
              ]
            : [],
  )

/** The facts of a built-in free-chat story's node the step reads: its place in the tree and the json of what a chat
 *  keeps of it. */
export interface LegacyNode {
  readonly id: number
  readonly parent: number | null
  readonly input: string | null
  readonly reply: string | null
  readonly status: string | null
  readonly sibling: string | null
}

/** A built-in free-chat story's node as a chat's: the same id and parent, its input, its status (a turn that wrote no
 *  prose, `omitted`, is a generated one with nothing in it), a swipe or a reword a retry and an edit an edit, its reply
 *  one step. No run snapshot: what that turn ran with was never recorded, and none is made up. */
export const chatTurnOfLegacy = (n: LegacyNode): ChatTurn => {
  const parts = partsOf(n.reply === null ? null : JSON.parse(n.reply))
  const sibling = n.sibling === "edit" ? "edit" : n.sibling === "swipe" || n.sibling === "reword" ? "retry" : undefined
  return {
    id: NodeId.make(n.id),
    parent: n.parent === null ? null : NodeId.make(n.parent),
    input: chatInputOf(n.input === null ? null : JSON.parse(n.input)),
    status: isChatStatus(n.status) ? n.status : "generated",
    ...(sibling && { sibling }),
    steps: parts.length ? [{ parts }] : [],
  }
}

const BUILTIN = "select id from card where coalesce(json_extract(origin, '$.via'), 'file') = 'builtin'"
const STORY_COLUMNS =
  "id, kind, card, title, head, next, updated, starred, persona, yields, pack, turns, last_input, policy"

/** v34 -> v35, in the transaction `upgrade` opens with foreign keys off (sqlite-schema.ts `rebuilds`). Under packages/app
 *  every statement is a synchronous request over the page's /__db bridge (docs/standards/app.md), so the step is a fixed
 *  number of them whatever the library holds: one read of the built-in stories' nodes (only what a chat keeps of each),
 *  one of their last inputs and the table's id high-water mark, the nodes and their searchable text each written once
 *  from a JSON array, and the rebuild in two statements around the chats' rows. The search text a chat's node keeps is
 *  its line, its note and its prose, as before; the told lines of an RP node go with the RP facts they came from. */
export function migrateConversations(db: Database) {
  const legacy = db
    .query<LegacyNode & { story: number }, []>(
      `select story, id, parent, json_extract(json, '$.input') as input, json_extract(json, '$.reply') as reply,
         json_extract(json, '$.proseStatus') as status, json_extract(json, '$.sibling') as sibling
       from node where story in (select id from story where card in (${BUILTIN}))`,
    )
    .all()
  const { seq, lasts } = db
    .query<{ seq: number | null; lasts: string | null }, []>(
      `select (select seq from sqlite_sequence where name = 'story') as seq,
         (select json_group_object(id, json(last_input)) from story where card in (${BUILTIN})) as lasts`,
    )
    .get()!
  if (legacy.length) {
    const turns = legacy.map((n) => ({ story: n.story, turn: chatTurnOfLegacy(n) }))
    db.query(
      `insert into node (story, id, parent, json)
         select json_extract(value, '$.story'), json_extract(value, '$.id'), json_extract(value, '$.parent'),
           json_extract(value, '$.json') from json_each(?) where true
       on conflict (story, id) do update set json = excluded.json`,
    ).run(
      JSON.stringify(
        turns.map(({ story, turn }) => ({ story, id: turn.id, parent: turn.parent, json: JSON.stringify(turn) })),
      ),
    )
    db.query(
      `insert into node_text (story, node, text, note, prose, told, is_turn)
         select json_extract(value, '$.story'), json_extract(value, '$.node'), json_extract(value, '$.text'),
           json_extract(value, '$.note'), json_extract(value, '$.prose'), '', json_extract(value, '$.isTurn')
         from json_each(?) where true
       on conflict (story, node) do update set text = excluded.text, note = excluded.note, prose = excluded.prose,
         told = excluded.told, is_turn = excluded.is_turn`,
    ).run(JSON.stringify(turns.map(({ story, turn }) => ({ story, node: turn.id, ...extractNodeText(turn) }))))
  }
  const last = Object.fromEntries(
    Object.entries((lasts ? JSON.parse(lasts) : {}) as Record<string, unknown>).map(([id, input]) => [
      id,
      input == null ? null : chatInputOf(input),
    ]),
  )
  db.exec(`${storyTableSqlV35("story_v35")};
    insert into story_v35 (${STORY_COLUMNS})
      select id, 'story', card, title, head, next, updated, starred, persona, yields, pack, turns, last_input, policy
      from story where card not in (${BUILTIN})`)
  db.query(
    `insert into story_v35 (id, kind, card, title, head, next, updated, starred, turns, last_input, chat)
       select id, 'chat', null, title, head, next, updated, starred, turns, json_extract(?1, '$."' || id || '"'), '{}'
       from story where card in (${BUILTIN})`,
  ).run(JSON.stringify(last))
  // An id once handed out never comes back: the rebuilt table starts its sequence where the old one stood, also when
  // the newest story is gone or none is left.
  const mark = Number.isSafeInteger(seq) ? seq! : 0
  db.exec(`drop table story;
    alter table story_v35 rename to story;
    ${STORY_INDEXES_SQL};
    ${TOOL_REF_SQL};
    delete from note_ref where story in (select id from story where kind = 'chat');
    delete from local where card in (${BUILTIN});
    delete from card_media where card in (${BUILTIN});
    delete from checkpoint_media where card in (${BUILTIN});
    delete from checkpoint where kind = 'card' and entity_id in (${BUILTIN});
    delete from card where id in (${BUILTIN});
    delete from sqlite_sequence where name = 'story';
    insert into sqlite_sequence (name, seq) select 'story', max(coalesce(max(id), 0), ${mark}) from story;
    ${gcSteps(64, unreachableBeforeWrites)
      .map((s) => s.sql)
      .join(";\n")}`)
}

/** What outside agents may do (runtime outside.ts), one row (#352). */
export const OUTSIDE_TABLE_SQL =
  "create table if not exists outside (id integer primary key check (id = 1), json text not null)"
