import type { Database } from "bun:sqlite"
import { normalizedAsset } from "@effect-tavern/runtime/src/storage.ts"
import type { TargetKind } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { checkpointObject } from "./checkpoint.ts"
import { unreachable } from "./sqlite-queries.ts"

export const VERSION_SQL = `
create table anchor(id text primary key, kind text not null, entity_id text not null, name text,
 is_pin integer not null default 0, hash text not null references blob(hash) on delete restrict,
 origin_edited integer not null default 0, created_at integer not null);
create unique index anchor_pin on anchor(kind,entity_id) where is_pin=1;
create index anchor_entity on anchor(kind,entity_id,created_at desc);
create index anchor_hash on anchor(hash);
create table anchor_media(anchor text not null references anchor(id) on delete cascade,path text not null,
 hash text not null references media_blob(hash) on delete restrict,primary key(anchor,path));
create index anchor_media_hash on anchor_media(hash);
create table card_draft(id text primary key,card text not null,title text,base_card text,
 base_hash text references blob(hash) on delete restrict, head_hash text not null references blob(hash) on delete restrict,
 summary text not null,surface text not null,conversation integer references story(id) on delete cascade,
 call_id text,created_at integer not null,opened_at integer,opened_card text);
create index card_draft_conversation on card_draft(conversation,created_at desc);
create index card_draft_base on card_draft(base_card);
create index card_draft_base_hash on card_draft(base_hash);
create index card_draft_head_hash on card_draft(head_hash);
create table card_draft_step(draft text not null references card_draft(id) on delete cascade,
 seq integer not null, hash text not null references blob(hash) on delete restrict,
 summary text not null,created_at integer not null, primary key(draft,seq));
create index card_draft_step_hash on card_draft_step(hash);`

/** v44. Resolve old base addresses before inserting any new objects. Never infer a lost base from the working row. */
export function migrateVersions(db: Database) {
  db.exec(`alter table card_draft rename to old_draft;
 drop index card_draft_base; drop index card_draft_conversation;
 ${VERSION_SQL}
 create temp table revisions(kind text,was text,hash text,primary key(kind,was));`)
  const stored = db
    .query<{ kind: TargetKind; was: string; body: string }, []>(`
 with refs(kind,was) as (
 select kind,hash from checkpoint union select 'card',hash from old_draft
 union select 'card',base_revision from old_draft
 union select target_kind,before_hash from mutation_receipt
 union select target_kind,after_hash from mutation_receipt)
 select kind,was,body from refs join blob on blob.hash=refs.was`)
    .all()
  const objects = stored.map(({ kind, was, body }) => ({
    kind,
    was,
    ...checkpointObject(normalizedAsset(kind, JSON.parse(body))),
  }))
  const working = db
    .query<{ kind: TargetKind; id: string; name: string; json: string }, []>(`
 select 'card' kind,id,null name,json from card union all select 'hat',id,name,json from hat
 union all select 'persona',id,name,json from persona union all select 'pack',id,name,json from pack
 union all select 'provider',id,name,json from provider union all select 'routing',null,null,json from routing`)
    .all()
  const current = working.map(({ kind, id, name, json }) => {
    const body = JSON.parse(json)
    const value =
      kind === "routing"
        ? body
        : kind === "card"
          ? { ...body, id }
          : kind === "persona"
            ? { id, name, text: body }
            : { ...body, id, name }
    return checkpointObject(normalizedAsset(kind, value))
  })
  db.query(`insert into revisions select value->>'kind',value->>'was',value->>'hash' from json_each(?)`).run(
    JSON.stringify(objects),
  )
  db.query(`insert or ignore into blob(hash,encoding,body,byte_len,created_at)
 select value->>'hash','utf8',value->>'body',value->>'size',? from json_each(?)`).run(
    Date.now(),
    JSON.stringify([...objects, ...current]),
  )
  db.exec(`insert into anchor(id,kind,entity_id,is_pin,hash,origin_edited,created_at)
 select lower(hex(randomblob(16))),c.kind,c.entity_id,1,r.hash,c.origin_edited,coalesce(c.updated_at,0)
 from checkpoint c join revisions r on r.kind=c.kind and r.was=c.hash;
 insert into card_draft(id,card,title,base_card,base_hash,head_hash,summary,surface,conversation,call_id,created_at,opened_at,opened_card)
 select d.id,d.card,d.title,d.base_card,b.hash,h.hash,d.summary,d.surface,d.conversation,d.call_id,d.created_at,d.opened_at,d.opened_card
 from old_draft d join revisions h on h.was=d.hash and h.kind='card'
 left join revisions b on b.was=d.base_revision and b.kind='card' order by d.rowid;
 update mutation_receipt set before_hash=(select hash from revisions where kind=target_kind and was=before_hash),
 after_hash=(select hash from revisions where kind=target_kind and was=after_hash);
 drop table checkpoint; drop table old_draft;
 delete from blob where hash in (select was from revisions) and ${unreachable};
 drop table revisions;`)
}
