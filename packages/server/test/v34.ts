// A genuine v34 library, for the tests of the steps from it (#352): a fresh library taken back to v34's `story` (a card
// on every row, none of v35's columns, v34's indexes) with no `tool_ref`, stamped 34. The node rows a test seeds are
// v34's too, each with the searchable text v34 wrote beside it (sqlite-search.ts `extractNodeText` on an RP node).
import type { Database } from "bun:sqlite"
import { extractNodeText } from "../src/sqlite-search.ts"
import { WRITES_SQL } from "../src/sqlite-writes.ts"

const forget = (removed: string) => `
  delete from agent_role where card=old.id and role in (${removed});
  delete from mutation_receipt where target_kind='agent' and target_id in (
    select 'card:' || old.id || ':' || role from (${removed}));`
/** A fresh install from when a card had roles of its own beside the four that ship and `story` still held `yields`/`policy`. */
export const asV51 = (db: Database) =>
  db.exec(`pragma foreign_keys = off;
drop table agent_role;
create table agent_role(card text not null default '', role text not null, json text not null, primary key(card,role));
create trigger card_agents_changed after update of json on card
when json_extract(old.json,'$.agents') is not json_extract(new.json,'$.agents') begin${forget(`
  select a.value->>'id' as role from json_each(old.json,'$.agents') a where not exists (
    select 1 from json_each(new.json,'$.agents') b where b.value->>'id'=a.value->>'id' and not exists (
      select 1 from (
        select fullkey,type,atom from json_tree(a.value) union all select fullkey,type,atom from json_tree(b.value)
      ) group by fullkey,type,atom having count(*)<>2))`)}
end;
create trigger card_agents_removed after delete on card begin${forget(
    "select value->>'id' as role from json_each(old.json,'$.agents')",
  )}
end;
create table story_v51 (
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
);
insert into story_v51 (id, kind, card, title, head, next, updated, starred, persona, yields, pack, turns, last_input, first_input, policy, chat, chat_grant)
  select id, kind, card, title, head, next, updated, starred, persona,
    case when kind = 'story' and json_extract(choices, '$.persona.kind') = 'card' then 1 else 0 end,
    pack, turns, last_input, first_input, null, chat, chat_grant
  from story;
drop table story;
alter table story_v51 rename to story;
create index story_card_updated on story(card, updated desc, id desc) where kind = 'story';
create index story_kind_updated on story(kind, updated desc, id desc);
create index story_updated_id on story(updated desc, id desc);
create index story_persona on story(persona) where persona is not null;
create index story_pack on story(pack) where pack is not null;
drop table if exists decision_provider;
drop table if exists decision_active;
create table if not exists decision (id integer primary key check (id = 1), json text not null);
pragma foreign_keys = on;
pragma user_version=51;`)

/** A fresh install before roles and the independent budget. */
export function asV47(db: Database) {
  asV51(db)
  db.exec(`drop trigger card_agents_changed; drop trigger card_agents_removed; drop trigger agent_receipt_removed;
    drop table agent_role; drop table budget;
    create table routing (id integer primary key check (id = 1), json text not null);
    pragma user_version=47;`)
}

/** A library with no draft yet taken back to v43: attachments on their lines, no external MCP, one checkpoint an asset,
 *  its files keyed by card, drafts unpinned. */
export function asV43(db: Database) {
  asV47(db)
  db.exec(`drop table agent_checkpoint;drop table attachment_ref;drop table external_mcp;drop table node_media;drop table media_stage;drop table card_draft_step;drop table card_draft;
 create table checkpoint_media (card text not null references card(id) on delete cascade, path text not null,
 hash text not null references media_blob(hash) on delete restrict, primary key (card, path));
 create index checkpoint_media_hash on checkpoint_media(hash);
 insert into checkpoint_media select a.entity_id,m.path,m.hash from anchor_media m join anchor a on a.id=m.anchor and a.is_pin=1;
 drop table anchor_media;
 create table checkpoint(kind text not null, entity_id text not null, hash text not null references blob(hash) on delete restrict,
 origin_edited integer not null, updated_at integer, primary key(kind,entity_id));
 create index checkpoint_hash on checkpoint(hash);
 insert into checkpoint select kind,entity_id,hash,origin_edited,nullif(created_at,0) from anchor where is_pin=1;
 drop table anchor;${WRITES_SQL};pragma user_version=43;`)
}
/** On a library no story has been written to yet (a fresh `open`). */
export const asV34 = (db: Database) => {
  asV43(db)
  db.exec(`pragma foreign_keys = off;
begin;
create table story_v34 (
  id integer primary key autoincrement,
  card text not null,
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
  policy text
);
drop table story;
alter table story_v34 rename to story;
create index story_card_updated on story(card, updated desc, id desc);
create index story_updated_id on story(updated desc, id desc);
create index story_persona on story(persona);
create index story_pack on story(pack);
drop table mutation_receipt;
drop table card_draft;
drop table outside;
drop table tool_ref;
pragma user_version = 34;
commit;
pragma foreign_keys = on;`)
}

export interface V34Story {
  readonly id: number
  readonly card: string
  readonly title?: string
  readonly starred?: boolean
  readonly head: number | null
  readonly turns?: number
  readonly last?: unknown
  /** RP nodes as v34 stored them: `id` and `parent` among their fields. */
  readonly nodes: readonly ({ readonly id: number; readonly parent: number | null } & Record<string, unknown>)[]
}

/** A v34 story with its nodes and their search rows, as v34's store wrote them. */
export const seedV34 = (db: Database, s: V34Story) => {
  db.query(
    `insert into story (id, card, title, head, next, updated, starred, turns, last_input) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.id,
    s.card,
    s.title ?? null,
    s.head,
    Math.max(0, ...s.nodes.map((n) => n.id + 1)),
    s.id,
    s.starred ? 1 : 0,
    s.turns ?? 0,
    s.last === undefined ? null : JSON.stringify(s.last),
  )
  for (const n of s.nodes) {
    db.query("insert into node (story, id, parent, json) values (?, ?, ?, ?)").run(
      s.id,
      n.id,
      n.parent,
      JSON.stringify(n),
    )
    const t = extractNodeText(n)
    db.query("insert into node_text (story, node, text, note, prose, told, is_turn) values (?, ?, ?, ?, ?, ?, ?)").run(
      s.id,
      n.id,
      t.text,
      t.note,
      t.prose,
      t.told,
      t.isTurn,
    )
  }
}
