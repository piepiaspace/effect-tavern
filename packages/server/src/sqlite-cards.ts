// The shelf's cards: a row a card, the card's json beside what the shelf lists it by (title, summary, facets, origin),
// so a listing never reads the json; anchored by its checkpoint unless built in, with its bundle files' pointers written
// in the same batch (sqlite-media.ts). A delete takes the card's stories and the player's row on it.
import type { Facets } from "@effect-tavern/runtime/src/assembly.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardRow, Origin } from "@effect-tavern/runtime/src/library.ts"
import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { removeAssetSteps } from "./sqlite-assets.ts"
import { batch, rows, run, type Step } from "./sqlite-batch.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { cardSnapshot, putMediaSteps, type PutMedia } from "./sqlite-media.ts"
import { gcHashesSteps, gcSteps } from "./sqlite-queries.ts"
import { objects } from "./sqlite-view.ts"

type Row = Record<string, unknown>
const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)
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
    /** The install's cards by id and title, with the summary, facets and origin `put` stored beside the json, the Card
     *  in the json column left unread. */
    list: (): CardRow[] => (q(cardListSql).all() as Row[]).map(cardRow),
    row: (id: string): CardRow | undefined => {
      const r = q(`select ${cardColumns} from card where id = ?`).get(id) as Row | null
      return r ? cardRow(r) : undefined
    },
    /** A card written whole with facets, origin, and optional `media` steps (sqlite-media.ts); none leaves files as is. */
    put: (card: Card, projected: Facets, origin: Origin, anchor = true, preJson?: string, media?: PutMedia) => {
      const json = preJson ?? cardBody(card)
      const write = cardWrite(card, json, projected, origin)
      const mediaSteps = putMediaSteps(card.id, media, anchor && origin.via !== "builtin")
      if (!anchor && !mediaSteps.length) {
        q(write.sql).run(...write.params!)
        return cardWritten(card, json, projected, origin)
      }
      const steps = [write]
      if (anchor && origin.via !== "builtin") {
        const obj = checkpointObject(checkpointValue("card", card))
        const prev = q("select hash from checkpoint where kind='card' and entity_id=?").get(card.id) as {
          hash: string
        } | null
        steps.push(...anchorSteps("card", card.id, obj, !!origin.edited))
        if (prev && prev.hash !== obj.hash) steps.push(...gcHashesSteps([prev.hash]))
      }
      const results = batch(db, [...steps, ...mediaSteps])
      if (mediaSteps.length) released(results.at(-1))
      return cardWritten(card, json, projected, origin)
    },
    putWithList: (
      card: Card,
      projected: Facets,
      origin: Origin,
      anchor = true,
      gc = true,
      preJson?: string,
      media?: PutMedia,
    ) => {
      const json = preJson ?? cardBody(card)
      const anchored = anchor && origin.via !== "builtin"
      const steps: Step[] = [cardWrite(card, json, projected, origin)]
      if (anchored) {
        steps.push(...anchorSteps("card", card.id, checkpointObject(checkpointValue("card", card)), !!origin.edited))
        if (gc) steps.push(...gcSteps())
      }
      const mediaSteps = putMediaSteps(card.id, media, anchored)
      const results = batch(db, [...steps, ...mediaSteps, rows(cardListSql)])
      if (mediaSteps.length) released(results.at(-2))
      return { written: cardWritten(card, json, projected, origin), cards: objects(results.at(-1)).map(cardRow) }
    },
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
