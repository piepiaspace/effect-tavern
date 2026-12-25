import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { unreachableBeforeAnchors } from "./sqlite-queries.ts"
// v43: a card no longer says whether it has a player character (`Card.hasPlayerCharacter`), and a card no longer keeps
// a writing pack for its new stories (`Local.pack`): a story takes the install's default and changes its own.

const FIELD = "$.hasPlayerCharacter"
type Json = Record<string, unknown>
const without = ({ hasPlayerCharacter: _gone, ...card }: Json): Json => card

/** The field leaves every stored card: the shelf's row and the values kept by hash (a checkpoint, a draft, a receipt's
 *  before and after), which take a new hash each, so all of them still open. Each statement crosses the app's bridge
 *  (docs/standards/app.md), so there is a fixed number of them, whatever the library holds. */
export function migrateCardPreferences(db: Database) {
  db.exec(`update local set json = json_remove(json, '$.pack') where json_type(json, '$.pack') is not null`)
  const rows = db
    .query<{ kind: "card" | "blob"; key: string; body: string }, []>(
      `select 'card' as kind, id as key, json as body from card where json_type(json, '${FIELD}') is not null
       union all
       select 'blob', hash, body from blob where hash in (
         select hash from checkpoint where kind = 'card' union select hash from card_draft
         union select base_revision from card_draft
         union select before_hash from mutation_receipt where target_kind = 'card'
         union select after_hash from mutation_receipt where target_kind = 'card'
       ) and json_type(body, '${FIELD}') is not null`,
    )
    .all()
  const parsed = rows.map((r) => ({ ...r, value: JSON.parse(r.body) as Json }))
  const cards = parsed
    .filter((r) => r.kind === "card")
    .map(({ key, value }) => ({
      id: key,
      json: JSON.stringify(without(value)),
    }))
  // a draft's base is the card's row as it stood, its hash kept without its body: the row's hash moves like a blob's
  const blobs = parsed.map(({ kind, key, value }) =>
    kind === "blob"
      ? { was: key, ...checkpointObject(without(value)) }
      : { was: checkpointObject({ ...value, id: key }).hash, ...checkpointObject({ ...without(value), id: key }) },
  )
  const of = (field: string, match: string) =>
    `(select json_extract(value, '$.${field}') from json_each(?1) where json_extract(value, '$.${match}')`
  const listed = (field: string) => `(select json_extract(value, '$.${field}') from json_each(?1))`
  if (cards.length) {
    const all = JSON.stringify(cards)
    db.query(
      `update card set json = ${of("json", "id")} = card.id), facets = json_remove(facets, '${FIELD}')
        where id in ${listed("id")}`,
    ).run(all)
    db.query(`update card set bytes = length(cast(json as blob)) where id in ${listed("id")}`).run(all)
  }
  if (blobs.length) {
    const all = JSON.stringify(blobs)
    db.query(
      `insert or ignore into blob (hash, encoding, body, byte_len, created_at)
        select json_extract(v.value, '$.hash'), b.encoding, json_extract(v.value, '$.body'),
          json_extract(v.value, '$.size'), b.created_at
        from json_each(?1) v join blob b on b.hash = json_extract(v.value, '$.was')`,
    ).run(all)
    for (const [table, column] of [
      ["checkpoint", "hash"],
      ["card_draft", "hash"],
      ["card_draft", "base_revision"],
      ["mutation_receipt", "before_hash"],
      ["mutation_receipt", "after_hash"],
    ])
      db.query(
        `update ${table} set ${column} = ${of("hash", "was")} = ${table}.${column}) where ${column} in ${listed("was")}`,
      ).run(all)
    db.query(`delete from blob where hash in ${listed("was")} and ${unreachableBeforeAnchors}`).run(all)
  }
}
