// The pointers of a card's bundle files (media-cas.ts keeps the bytes). `media_blob` is one row a stored object;
// `card_media` maps a card's bundle paths onto them as the card stands, `checkpoint_media` as its anchor stands, so a
// workshop save leaves both alone, a pin copies the first onto the second (dropping what the card no longer names), a
// revert copies the second back, and an install sets both when it anchors. Every write that may leave an object
// unreferenced ends on `mediaGcStep`, in the same transaction: the hashes it deletes are what the caller hands the pool
// to delete after commit (`releasedOf`).
import type { Database } from "bun:sqlite"
import { rows, run, type Step } from "./sqlite-batch.ts"
import type { checkpointStore } from "./sqlite-checkpoints.ts"
import { objects } from "./sqlite-view.ts"

export const MEDIA_TABLES_SQL = `
create table if not exists media_blob (hash text primary key, ext text not null, mime text not null, byte_len integer not null,
  created_at integer not null);
create table if not exists card_media (card text not null references card(id) on delete cascade, path text not null,
  hash text not null references media_blob(hash) on delete restrict, primary key (card, path));
create index if not exists card_media_hash on card_media(hash);
create table if not exists checkpoint_media (card text not null references card(id) on delete cascade, path text not null,
  hash text not null references media_blob(hash) on delete restrict, primary key (card, path));
create index if not exists checkpoint_media_hash on checkpoint_media(hash);`

/** One bundle file of a card as an install found it: its path in the bundle, and the stored object it is. */
export interface MediaRow {
  readonly path: string
  readonly hash: string
  readonly ext: string
  readonly mime: string
  readonly bytes: number
}

const GC_SQL = `delete from media_blob where not exists (select 1 from card_media where card_media.hash = media_blob.hash)
  and not exists (select 1 from anchor_media where anchor_media.hash=media_blob.hash)
  and not exists (select 1 from checkpoint_media where checkpoint_media.hash = media_blob.hash) returning hash`
/** Deletes every object no pointer reaches; its rows are the hashes for the pool. Last in its batch. */
const mediaGcStep = (): Step => rows(GC_SQL)
/** The hashes a `mediaGcStep` released, from its result in the batch. */
const releasedOf = (result: unknown): string[] => objects(result).map((r) => r["hash"] as string)

const copyMedia = (from: "card_media" | "checkpoint_media", to: "card_media" | "checkpoint_media", card: string) => [
  run(`delete from ${to} where card=?`, card),
  run(`insert into ${to}(card,path,hash) select card,path,hash from ${from} where card=?`, card),
]

/** An install's files: the objects known, the card's paths replaced, and the anchor's too when the install anchors. */
const bindMediaSteps = (card: string, media: readonly MediaRow[], anchor: boolean): Step[] => {
  const json = JSON.stringify(media)
  return [
    run(
      `insert or ignore into media_blob(hash,ext,mime,byte_len,created_at)
       select json_extract(value,'$.hash'), json_extract(value,'$.ext'), json_extract(value,'$.mime'),
         json_extract(value,'$.bytes'), ? from json_each(?)`,
      Date.now(),
      json,
    ),
    run("delete from card_media where card=?", card),
    run(
      `insert into card_media(card,path,hash)
       select ?, json_extract(value,'$.path'), json_extract(value,'$.hash') from json_each(?)`,
      card,
      json,
    ),
    ...(anchor ? copyMedia("card_media", "checkpoint_media", card) : []),
  ]
}

/** A pin: the card keeps only the paths it names (`paths`), and the anchor becomes what the card has. */
const pinMediaSteps = (card: string, paths: readonly string[]): Step[] => [
  run(
    "delete from card_media where card=? and path not in (select value from json_each(?))",
    card,
    JSON.stringify(paths),
  ),
  ...copyMedia("card_media", "checkpoint_media", card),
]

/** A revert: the card's files are the anchor's again. */
const revertMediaSteps = (card: string): Step[] => copyMedia("checkpoint_media", "card_media", card)

/** A card's files as it stands: path, object and the URL extension; sorted by path. Pure read (no write batch). */
const cardMedia = (db: Database, card: string): { path: string; hash: string; ext: string }[] =>
  db
    .query<{ path: string; hash: string; ext: string }, [string]>(
      "select cm.path, cm.hash, mb.ext from card_media cm join media_blob mb on mb.hash=cm.hash where cm.card=? order by cm.path",
    )
    .all(card)

/** Every object the library points at, pure read (no write batch). */
const mediaBlobs = (db: Database): { hash: string; ext: string; bytes: number }[] =>
  db
    .query<{ hash: string; ext: string; bytes: number }, []>(
      "select hash, ext, byte_len as bytes from media_blob order by hash",
    )
    .all()

/** Card snapshot including its `card_media` paths in a single read (avoids a second bridge crossing on workshop save). */
export const cardSnapshot = (db: Database, id: string) => {
  const r = db
    .query<{ json: string; origin: string | null; media_paths: string | null }, [string]>(
      "select c.json, c.origin, (select json_group_array(path) from card_media where card = c.id) as media_paths from card c where c.id=?",
    )
    .get(id)
  return r
    ? {
        json: r.json,
        origin: r.origin,
        mediaPaths: (r.media_paths ? JSON.parse(r.media_paths) : []) as readonly string[],
      }
    : null
}

/** A card write's media steps, GC last: an install's rows, a revert's `"checkpoint"`, a removal's `[]` (the cascade
 *  has taken the pointers already); none, the card's files stand. */
export type PutMedia = readonly MediaRow[] | "checkpoint" | { anchor: string }
export const putMediaSteps = (card: string, media: PutMedia | undefined, anchor: boolean): Step[] =>
  media === undefined
    ? []
    : [
        ...(media === "checkpoint"
          ? revertMediaSteps(card)
          : "anchor" in media
            ? [
                run("delete from card_media where card=?", card),
                run(
                  "insert into card_media(card,path,hash) select ?,path,hash from anchor_media where anchor=?",
                  card,
                  media.anchor,
                ),
              ]
            : media.length || anchor
              ? bindMediaSteps(card, media, anchor)
              : []),
        mediaGcStep(),
      ]

/** The library's media side over one connection: what a write released goes to the pool after commit (`onRelease`,
 *  set once by the library that owns the pool), a pin that carries a card's files, and the pointers read. */
export const mediaPointers = (db: Database, store: ReturnType<typeof checkpointStore>) => {
  let release: (hashes: readonly string[]) => void = () => {}
  const released = (result: unknown) => {
    const hashes = releasedOf(result)
    if (hashes.length) release(hashes)
  }
  type Pin = Parameters<typeof store.pin>
  return {
    released,
    checkpoints: {
      ...store,
      remove: (a: Parameters<typeof store.drop>[0]) => released(store.drop(a, mediaGcStep())),
      /** A pin; on a card, also its files: it keeps the ones it names (`mediaPaths`) and the anchor takes them. */
      pin: (
        kind: Pin[0],
        id: string,
        obj: Pin[2],
        edited: boolean,
        at: number,
        prev?: Pin[5],
        mediaPaths?: readonly string[],
        guard: Step[] = [],
      ) => {
        if (kind !== "card" || mediaPaths === undefined)
          return void store.pin(kind, id, obj, edited, at, prev, [], guard)
        released(
          store.pin(kind, id, obj, edited, at, prev, [...pinMediaSteps(id, mediaPaths), mediaGcStep()], guard).at(-1),
        )
      },
    },
    media: {
      onRelease: (f: (hashes: readonly string[]) => void) => void (release = f),
      of: (card: string) => cardMedia(db, card),
      blobs: () => mediaBlobs(db),
    },
  }
}
