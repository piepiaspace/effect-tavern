// Working rows and immutable anchors, read together on either SQLite host.
import type { Database } from "bun:sqlite"
import type { Origin } from "@effect-tavern/runtime/src/library.ts"
import { type NamedAnchor, type CheckpointKind, type ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { checkpointObject } from "./checkpoint.ts"
import { requireRow, batch, run, type Step } from "./sqlite-batch.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"

interface AssetRow {
  id: string
  name: string | null
  json: string | null
  origin: string | null
}
function assets(kind: CheckpointKind) {
  if (kind === "card") return "select id, null as name, json, origin from card"
  return `select id, name, json, null as origin from ${kind}`
}
function assetValue(kind: CheckpointKind, row: AssetRow) {
  const raw = row.json === null ? undefined : JSON.parse(row.json)
  if (kind === "persona") return { id: row.id, name: row.name, text: raw }
  if (kind === "card") return { ...raw, id: row.id }
  return { ...raw, id: row.id, name: row.name }
}

export function anchorSteps(
  kind: CheckpointKind,
  id: string,
  obj: ReturnType<typeof checkpointObject>,
  edited = false,
  updatedAt: number | null = null,
) {
  return [
    run(
      "insert or ignore into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,?)",
      obj.hash,
      obj.body,
      obj.size,
      Date.now(),
    ),
    run(
      `insert into anchor(id,is_pin,kind,entity_id,hash,origin_edited,created_at) values(lower(hex(randomblob(16))),1,?,?,?,?,?)
       on conflict(kind,entity_id) where is_pin=1 do update
       set hash=excluded.hash, origin_edited=excluded.origin_edited, created_at=excluded.created_at`,
      kind,
      id,
      obj.hash,
      Number(edited),
      updatedAt ?? 0,
    ),
  ]
}

/** Seed a newly created asset without overwriting an editor's existing pin or storing an unused blob. */
export function initialAnchor(kind: CheckpointKind, id: string, obj: ReturnType<typeof checkpointObject>) {
  return [
    run(
      "insert or ignore into blob(hash,encoding,body,byte_len,created_at) select ?,'utf8',?,?,? where not exists(select 1 from anchor where is_pin=1 and kind=? and entity_id=?)",
      obj.hash,
      obj.body,
      obj.size,
      Date.now(),
      kind,
      id,
    ),
    run(
      "insert or ignore into anchor(id,is_pin,kind,entity_id,hash,origin_edited,created_at) values(lower(hex(randomblob(16))),1,?,?,?,0,0)",
      kind,
      id,
      obj.hash,
    ),
  ]
}

/** Seed a newly created pack without overwriting an editor's existing pin or storing an unused blob. */
export const initialPackAnchor = (id: string, obj: ReturnType<typeof checkpointObject>) =>
  initialAnchor("pack", id, obj)

export const CHECKPOINT_TABLES_SQL = `
create table if not exists blob(hash text primary key, encoding text not null, body text not null, byte_len integer not null, created_at integer not null);
create table if not exists call_ref(seq integer not null references call(seq) on delete cascade, hash text not null references blob(hash) on delete restrict, primary key(seq,hash));
create index if not exists call_ref_hash on call_ref(hash);`

export function checkpointStore(db: Database) {
  const named = (kind: CheckpointKind, entity: string, id?: string) =>
    db
      .query<NamedAnchor, [string, string, string | null]>(
        `select id,name,hash,created_at as createdAt,origin_edited as originEdited from anchor
    where kind=?1 and entity_id=?2 and is_pin=0 and (?3 is null or id=?3) order by created_at desc,rowid desc`,
      )
      .all(kind, entity, id ?? null)
      .map((a) => ({ ...a, originEdited: !!a.originEdited }))
  const exists = (a: NamedAnchor) =>
    requireRow("asset-changed", "select 1 from anchor where id=? and is_pin=0 and hash=?", a.id, a.hash)
  return {
    named,
    exists,
    create(
      kind: CheckpointKind,
      entity: string,
      name: string,
      obj: ReturnType<typeof checkpointObject>,
      originEdited: boolean,
      held: Step,
      paths: readonly string[],
    ) {
      const id = crypto.randomUUID(),
        createdAt = Date.now()
      batch(db, [
        held,
        run(
          "insert or ignore into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,?)",
          obj.hash,
          obj.body,
          obj.size,
          createdAt,
        ),
        run(
          "insert into anchor(id,kind,entity_id,name,hash,origin_edited,created_at) values(?,?,?,?,?,?,?)",
          id,
          kind,
          entity,
          name,
          obj.hash,
          Number(originEdited),
          createdAt,
        ),
        ...(paths.length
          ? [
              run(
                "insert into anchor_media(anchor,path,hash) select ?,path,hash from card_media where card=? and path in (select value from json_each(?))",
                id,
                entity,
                JSON.stringify(paths),
              ),
            ]
          : []),
      ])
      return { id, name, hash: obj.hash, createdAt, originEdited }
    },
    rename(a: NamedAnchor, name: string) {
      batch(db, [exists(a), run("update anchor set name=? where id=?", name, a.id)])
      return { ...a, name }
    },
    drop(a: NamedAnchor, media: Step, beforeDelete: readonly Step[] = []) {
      return batch(db, [
        exists(a),
        ...beforeDelete,
        run("delete from anchor where id=?", a.id),
        ...gcHashesSteps([a.hash], 0),
        media,
      ]).at(-1)
    },
    read(kind: CheckpointKind, id: string) {
      const row = db
        .query<
          AssetRow & { anchor: string; hash: ObjectId; updated_at: number | null; origin_edited: number },
          [string, string]
        >(
          `select w.*, a.id as anchor,a.hash,nullif(a.created_at,0) as updated_at,a.origin_edited from (${assets(kind)}) w join anchor a on a.is_pin=1 and a.entity_id=w.id and a.kind=? where w.id=?`,
        )
        .get(kind, id)
      if (!row) return undefined
      return {
        pin: row.anchor,
        held:
          kind === "card"
            ? requireRow(
                "card-changed",
                "select 1 from card where id=? and json=? and origin is ?",
                id,
                row.json,
                row.origin,
              )
            : requireRow(
                "asset-changed",
                `select 1 from ${kind} where id=? and json=? and name=?`,
                id,
                row.json,
                row.name,
              ),
        value: assetValue(kind, row),
        origin: row.origin ? (JSON.parse(row.origin) as Origin) : undefined,
        anchor: { hash: row.hash, updatedAt: row.updated_at, originEdited: !!row.origin_edited },
      }
    },
    body: (hash: ObjectId): unknown =>
      JSON.parse(db.query<{ body: string }, [string]>("select body from blob where hash=?").get(hash)!.body),
    pin: (
      kind: CheckpointKind,
      id: string,
      obj: ReturnType<typeof checkpointObject>,
      edited: boolean,
      at: number,
      prevHash?: ObjectId,
      extra: readonly Step[] = [],
      guard: Step[] = [],
    ): unknown[] => {
      const prev =
        prevHash ??
        db
          .query<{ hash: ObjectId }, [string, string]>(
            "select hash from anchor where is_pin=1 and kind=? and entity_id=?",
          )
          .get(kind, id)?.hash
      const gc = prev && prev !== obj.hash ? gcHashesSteps([prev]) : []
      return batch(db, [...guard, ...anchorSteps(kind, id, obj, edited, at), ...gc, ...extra])
    },
  }
}
