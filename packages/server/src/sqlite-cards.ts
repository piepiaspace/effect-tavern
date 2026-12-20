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
import { cardSnapshot, putMediaSteps, type PutMedia } from "./sqlite-media.ts"
import { gcSteps, parse, type Row } from "./sqlite-queries.ts"
import { objects } from "./sqlite-view.ts"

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
function cardWrite({ id, ...card }: Card, json: string, projected: Facets, origin: Origin) {
  return run(
    // an upsert, never `insert or replace`: a replace deletes the row, and the delete would cascade to its media pointers
    `insert into card (id,title,json,updated,summary,facets,origin) values (?,?,?,?,?,?,?) on conflict(id) do update set
      title=excluded.title, json=excluded.json, updated=excluded.updated, summary=excluded.summary,
      facets=excluded.facets, origin=excluded.origin`,
    id,
    card.title ?? id,
    json,
    Date.now(),
    card.summary ?? null,
    JSON.stringify(projected),
    JSON.stringify(origin),
  )
}
const cardColumns = "id, title, summary, facets, origin"
const cardListSql = `select ${cardColumns} from card order by title`
const WORLD_PARTS = ["state", "logic", "storybook"] as const
const cardIndexSql = `select id, title, summary, json_extract(facets, '$.exports') as exports, length(cast(json as blob)) as bytes, ${WORLD_PARTS.map(
  (part) => `json_type(json, '$.${part}') is not null as ${part}`,
).join(", ")} from card order by title`
const cardRow = (r: Row): CardRow => ({
  id: CardId.make(r["id"] as string, { disableChecks: true }),
  title: r["title"] as string,
  ...(r["summary"] ? { summary: r["summary"] as string } : {}),
  ...(r["facets"] ? { facets: JSON.parse(r["facets"] as string) as Facets } : {}),
  origin: r["origin"] ? (JSON.parse(r["origin"] as string) as Origin) : { via: "file" },
})
const cardBody = ({ id: _id, ...body }: Card) => JSON.stringify(body)
const removeCardSteps = (id: string) => [
  ...removeAssetSteps("card", id, [
    run("delete from story where card=?", id),
    run("delete from local where card=?", id),
  ]),
  ...putMediaSteps(id, [], false),
]

/** `released`: what a batch's media GC let go, handed to the pool once committed (sqlite-media.ts `mediaPointers`). */
export const cardStore = (db: Database, released: (result: unknown) => void) => {
  const q = (sql: string) => db.query(sql)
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
    }: { anchor?: boolean; gc?: boolean; preJson?: string; media?: PutMedia; list?: boolean } = {},
  ) => {
    const json = preJson ?? cardBody(card)
    const anchored = anchor
    const write = cardWrite(card, json, projected, origin)
    const mediaSteps = putMediaSteps(card.id, media, anchored)
    if (!list && !anchored && !mediaSteps.length) {
      q(write.sql).run(...write.params!)
      return { written: cardWritten(card, json, projected, origin), cards: [] as CardRow[] }
    }
    const steps: Step[] = [write]
    if (anchored) {
      steps.push(...anchorSteps("card", card.id, checkpointObject(checkpointValue("card", card)), !!origin.edited))
      if (gc) steps.push(...gcSteps())
    }
    const results = batch(db, list ? [...steps, ...mediaSteps, rows(cardListSql)] : [...steps, ...mediaSteps])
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
        "update card set json=?,title=?,summary=?,facets=?,origin=?,updated=? where id=? and json=? and origin is ?",
      ).run(
        json,
        card.title ?? id,
        card.summary ?? null,
        JSON.stringify(projected),
        JSON.stringify(origin),
        Date.now(),
        id,
        previous.json,
        previous.origin,
      ).changes
      return written ? cardWritten(card, json, projected, origin) : undefined // none when the row moved under it
    },
    /** A card written over its row after `steps`, in their batch (a catalog write: the held row's check, the receipt). */
    replaceIn: (card: Card, projected: Facets, origin: Origin, steps: Step[]): CardWritten => {
      const json = cardBody(card)
      batch(db, [
        ...steps,
        run(
          "update card set json=?,title=?,summary=?,facets=?,origin=?,updated=? where id=?",
          json,
          card.title ?? card.id,
          card.summary ?? null,
          JSON.stringify(projected),
          JSON.stringify(origin),
          Date.now(),
          card.id,
        ),
      ])
      return cardWritten(card, json, projected, origin)
    },
    /** The install's cards by id and title, with the summary, facets and origin `put` stored beside the json, the Card
     *  in the json column left unread. */
    list: (): CardRow[] => (q(cardListSql).all() as Row[]).map(cardRow),
    /** The shelf as the catalog lists it (runtime catalog/op.ts `ShelfEntry`): each card's id, title and summary, its
     *  json's size in bytes and the parts of a world it declares, read off the json in the one query. */
    index: (): ShelfEntry[] =>
      (q(cardIndexSql).all() as Row[]).map((r) => ({
        id: CardId.make(r["id"] as string, { disableChecks: true }),
        title: r["title"] as string,
        ...(r["summary"] ? { summary: r["summary"] as string } : {}),
        bytes: r["bytes"] as number,
        world: WORLD_PARTS.filter((part) => r[part]),
        ...(typeof r["exports"] === "string" && {
          exports: JSON.parse(r["exports"]) as NonNullable<ShelfEntry["exports"]>,
        }),
      })),
    row: (id: string): CardRow | undefined => {
      const r = q(`select ${cardColumns} from card where id = ?`).get(id) as Row | null
      return r ? cardRow(r) : undefined
    },
    /** A card written whole with facets, origin, and optional `media` steps (sqlite-media.ts); none leaves files as is. */
    put: (card: Card, projected: Facets, origin: Origin, anchor = true, preJson?: string, media?: PutMedia) =>
      putCard(card, projected, origin, { anchor, preJson, media }).written,
    putWithList: (
      card: Card,
      projected: Facets,
      origin: Origin,
      anchor = true,
      gc = true,
      preJson?: string,
      media?: PutMedia,
    ) => putCard(card, projected, origin, { anchor, gc, preJson, media, list: true }),
    /** One card's json column, parsed (decoded by the caller); none when the table has no such id. */
    get: (id: string): unknown => parse<unknown>(q("select json from card where id = ?").get(id) as Row | null),
    /** The card, its stories (with their nodes and calls via cascade), and the player's local row on it. */
    del: (id: string) => released(batch(db, removeCardSteps(id)).at(-1)),
    delWithList: (id: string): CardRow[] => {
      const results = batch(db, [...removeCardSteps(id), rows(cardListSql)])
      released(results.at(-2))
      return objects(results.at(-1)).map(cardRow)
    },
  }
}
