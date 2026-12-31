// The shelf's cards: a row a card, the card's json beside what the shelf lists it by (title, summary, facets, origin),
// so a listing never reads the json; anchored by its checkpoint, with its bundle files' pointers written
// in the same batch (sqlite-media.ts). A delete takes the card's stories and the player's row on it.
import type { Facets } from "@effect-tavern/runtime/src/assembly.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardRow, Origin } from "@effect-tavern/runtime/src/library.ts"
import type { ShelfEntry } from "@effect-tavern/runtime/src/catalog/op.ts"
import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { removeAssetSteps } from "./sqlite-assets.ts"
import { batch, rows, run, type Step } from "./sqlite-batch.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import {
  cardSnapshot,
  mediaGcCardRemovalCollector,
  mediaGcCollectSteps,
  mediaGcFinishStep,
  putMediaSteps,
  type PutMedia,
} from "./sqlite-media.ts"
import { gcCheckpointCollector, gcCollectSteps, gcFinishSteps, parse, type Row } from "./sqlite-queries.ts"
import { objects } from "./sqlite-view.ts"

const utf8 = new TextEncoder()
const utf8Bytes = (s: string) => utf8.encode(s).byteLength
const WORLD_PARTS = ["state", "logic", "storybook"] as const
const worldJson = (card: Card): string => JSON.stringify(WORLD_PARTS.filter((part) => card[part] !== undefined))

/** What a card write stored: the json's length (the shelf weighs its prepared card by it), and the shelf row as a
 *  read of it would answer (`cardRow`), so a write needs no read after it. */
export interface CardWritten {
  bytes: number
  row: CardRow
}
const cardWritten = (card: Card, json: string, projected: Facets, origin: Origin): CardWritten => ({
  bytes: json.length,
  row: {
    id: card.id,
    title: card.title ?? card.id,
    ...(card.summary ? { summary: card.summary } : {}),
    facets: projected,
    origin,
  },
})
function cardWrite(card: Card, json: string, projected: Facets, origin: Origin) {
  return run(
    // an upsert, never `insert or replace`: a replace deletes the row, and the delete would cascade to its media pointers
    `insert into card (id,title,json,updated,summary,facets,origin,bytes,world) values (?,?,?,?,?,?,?,?,?) on conflict(id) do update set
      title=excluded.title, json=excluded.json, updated=excluded.updated, summary=excluded.summary,
      facets=excluded.facets, origin=excluded.origin, bytes=excluded.bytes, world=excluded.world`,
    card.id,
    card.title ?? card.id,
    json,
    Date.now(),
    card.summary ?? null,
    JSON.stringify(projected),
    JSON.stringify(origin),
    utf8Bytes(json),
    worldJson(card),
  )
}
const cardColumns = "id, title, summary, facets, origin"
const cardListSql = `select ${cardColumns} from card order by title`
const cardIndexSql =
  "select id, title, summary, json_extract(facets, '$.exports') as exports, bytes, world from card order by title"
const cardRow = (r: Row): CardRow => ({
  id: CardId.make(r["id"] as string, { disableChecks: true }),
  title: r["title"] as string,
  ...(r["summary"] ? { summary: r["summary"] as string } : {}),
  ...(r["facets"] ? { facets: JSON.parse(r["facets"] as string) as Facets } : {}),
  origin: r["origin"] ? (JSON.parse(r["origin"] as string) as Origin) : { via: "file" },
})
const cardBody = ({ id: _id, ...body }: Card) => JSON.stringify(body)
const removeCardSteps = (id: string) => [
  ...mediaGcCollectSteps([mediaGcCardRemovalCollector(id)]),
  ...removeAssetSteps("card", id, [
    run("delete from story where card=?", id),
    run("delete from local where card=?", id),
  ]),
  mediaGcFinishStep(),
]

/** `released`: what a batch's media GC let go, handed to the pool once committed (sqlite-media.ts `mediaPointers`). */
export const cardStore = (db: Database, released: (result: unknown) => void, onConfigWrite?: () => void) => {
  const q = (sql: string) => db.query(sql)
  const bump = () => onConfigWrite?.()
  const putCard = (
    card: Card,
    projected: Facets,
    origin: Origin,
    {
      anchor = true,
      gc = true,
      preJson,
      media,
      list = false,
      guard = [],
    }: { anchor?: boolean; gc?: boolean; preJson?: string; media?: PutMedia; list?: boolean; guard?: Step[] } = {},
  ) => {
    const json = preJson ?? cardBody(card)
    const anchored = anchor
    const write = cardWrite(card, json, projected, origin)
    const mediaSteps = putMediaSteps(card.id, media, anchored)
    if (!list && !anchored && !mediaSteps.length && !guard.length) {
      q(write.sql).run(...write.params!)
      bump()
      return { written: cardWritten(card, json, projected, origin), cards: [] as CardRow[] }
    }
    const steps: Step[] = [...guard]
    if (anchored && gc) steps.push(...gcCollectSteps([gcCheckpointCollector("card", card.id)]))
    steps.push(write)
    if (anchored) {
      steps.push(...anchorSteps("card", card.id, checkpointObject(checkpointValue("card", card)), !!origin.edited))
      if (gc) steps.push(...gcFinishSteps())
    }
    const results = batch(db, list ? [...steps, ...mediaSteps, rows(cardListSql)] : [...steps, ...mediaSteps])
    bump()
    if (mediaSteps.length) released(results.at(list ? -2 : -1))
    return {
      written: cardWritten(card, json, projected, origin),
      cards: list ? objects(results.at(-1)).map(cardRow) : ([] as CardRow[]),
    }
  }
  return {
    snapshot: (id: string) => cardSnapshot(db, id),
    replace: (
      id: string,
      previous: { json: string; origin: string | null },
      card: Card,
      projected: Facets,
      origin: Origin,
    ): CardWritten | undefined => {
      const { id: _id, ...body } = card
      const json = JSON.stringify(body)
      const written = q(
        "update card set json=?,title=?,summary=?,facets=?,origin=?,updated=?,bytes=?,world=? where id=? and json=? and origin is ?",
      ).run(
        json,
        card.title ?? id,
        card.summary ?? null,
        JSON.stringify(projected),
        JSON.stringify(origin),
        Date.now(),
        utf8Bytes(json),
        worldJson(card),
        id,
        previous.json,
        previous.origin,
      ).changes
      if (written) bump()
      return written ? cardWritten(card, json, projected, origin) : undefined // none when the row moved under it
    },
    /** A card written over its row after `steps`, in their batch (a catalog write: the held row's check, the receipt). */
    replaceIn: (card: Card, projected: Facets, origin: Origin, steps: Step[]): CardWritten => {
      const json = cardBody(card)
      batch(db, [
        ...steps,
        run(
          "update card set json=?,title=?,summary=?,facets=?,origin=?,updated=?,bytes=?,world=? where id=?",
          json,
          card.title ?? card.id,
          card.summary ?? null,
          JSON.stringify(projected),
          JSON.stringify(origin),
          Date.now(),
          utf8Bytes(json),
          worldJson(card),
          card.id,
        ),
      ])
      bump()
      return cardWritten(card, json, projected, origin)
    },
    /** The install's cards by id and title, with the summary, facets and origin `put` stored beside the json, the Card
     *  in the json column left unread. */
    list: (): CardRow[] => (q(cardListSql).all() as Row[]).map(cardRow),
    /** The shelf as the catalog lists it (runtime catalog/op.ts `ShelfEntry`): each card's id, title and summary, its
     *  json's size in bytes and the parts of a world it declares, read without touching `card.json`. */
    index: (): ShelfEntry[] =>
      (q(cardIndexSql).all() as Row[]).map((r) => ({
        id: CardId.make(r["id"] as string, { disableChecks: true }),
        title: r["title"] as string,
        ...(r["summary"] ? { summary: r["summary"] as string } : {}),
        bytes: (r["bytes"] as number) ?? 0,
        world: r["world"] ? (JSON.parse(r["world"] as string) as ShelfEntry["world"]) : [],
        ...(typeof r["exports"] === "string" && {
          exports: JSON.parse(r["exports"]) as NonNullable<ShelfEntry["exports"]>,
        }),
      })),
    row: (id: string): CardRow | undefined => {
      const r = q(`select ${cardColumns} from card where id = ?`).get(id) as Row | null
      return r ? cardRow(r) : undefined
    },
    /** A card written whole with facets, origin, and optional `media` steps (sqlite-media.ts); none leaves files as is. */
    put: (
      card: Card,
      projected: Facets,
      origin: Origin,
      anchor = true,
      preJson?: string,
      media?: PutMedia,
      guard?: Step[],
    ) => putCard(card, projected, origin, { anchor, preJson, media, guard }).written,
    putWithList: (
      card: Card,
      projected: Facets,
      origin: Origin,
      anchor = true,
      gc = true,
      preJson?: string,
      media?: PutMedia,
      guard?: Step[],
    ) => putCard(card, projected, origin, { anchor, gc, preJson, media, list: true, guard }),
    /** One card's json column, parsed (decoded by the caller); none when the table has no such id. */
    get: (id: string): unknown => parse<unknown>(q("select json from card where id = ?").get(id) as Row | null),
    /** The card, its stories (with their nodes and calls via cascade), and the player's local row on it. */
    del: (id: string) => {
      const res = batch(db, removeCardSteps(id))
      bump()
      released(res.at(-1))
    },
    delWithList: (id: string): CardRow[] => {
      const results = batch(db, [...removeCardSteps(id), rows(cardListSql)])
      bump()
      released(results.at(-2))
      return objects(results.at(-1)).map(cardRow)
    },
  }
}
