// Working rows and immutable anchors, read together on either SQLite host.
import type { Database } from "bun:sqlite"
import type { Origin } from "@effect-tavern/runtime/src/library.ts"
import { type CheckpointKind, type ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { checkpointObject } from "./checkpoint.ts"
import { batch, run, type Step } from "./sqlite-batch.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"

interface AssetRow {
  id: string
  name: string | null
  json: string | null
  origin: string | null
}
function assets(kind: CheckpointKind) {
  if (kind === "card")
    return "select id, null as name, json, origin from card where coalesce(json_extract(origin, '$.via'), 'file') != 'builtin'"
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
      "insert or replace into checkpoint(kind,entity_id,hash,origin_edited,updated_at) values(?,?,?,?,?)",
      kind,
      id,
      obj.hash,
      Number(edited),
      updatedAt,
    ),
  ]
}

/** Seed a newly created asset without overwriting an editor's existing pin or storing an unused blob. */
export function initialAnchor(kind: CheckpointKind, id: string, obj: ReturnType<typeof checkpointObject>) {
  return [
    run(
      "insert or ignore into blob(hash,encoding,body,byte_len,created_at) select ?,'utf8',?,?,? where not exists(select 1 from checkpoint where kind=? and entity_id=?)",
      obj.hash,
      obj.body,
      obj.size,
      Date.now(),
      kind,
      id,
    ),
    run(
      "insert or ignore into checkpoint(kind,entity_id,hash,origin_edited,updated_at) values(?,?,?,0,null)",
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
create table if not exists checkpoint(kind text not null, entity_id text not null, hash text not null references blob(hash) on delete restrict,
  origin_edited integer not null, updated_at integer, primary key(kind,entity_id));
create index if not exists checkpoint_hash on checkpoint(hash);
create table if not exists call_ref(seq integer not null references call(seq) on delete cascade, hash text not null references blob(hash) on delete restrict, primary key(seq,hash));
create index if not exists call_ref_hash on call_ref(hash);`

export function checkpointStore(db: Database) {
  return {
    read(kind: CheckpointKind, id: string) {
      const row = db
        .query<AssetRow & { hash: ObjectId; updated_at: number | null; origin_edited: number }, [string, string]>(
          `select w.*, a.hash,a.updated_at,a.origin_edited from (${assets(kind)}) w join checkpoint a on a.entity_id=w.id and a.kind=? where w.id=?`,
        )
        .get(kind, id)
      if (!row) return undefined
      const raw = row.json === null ? undefined : JSON.parse(row.json)
      return {
        value: assetValue(kind, row),
        raw,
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
    ): unknown[] => {
      const prev =
        prevHash ??
        db
          .query<{ hash: ObjectId }, [string, string]>("select hash from checkpoint where kind=? and entity_id=?")
          .get(kind, id)?.hash
      const gc = prev && prev !== obj.hash ? gcHashesSteps([prev]) : []
      return batch(db, [...anchorSteps(kind, id, obj, edited, at), ...gc, ...extra])
    },
  }
}
