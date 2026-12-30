// v52: a card's theater that reads the state says it is written after record. Keep the test of what reads it here as v52
// had it: neither the current card decoder nor a later placeholder decides which theaters this step stamps.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

interface Theater {
  text?: string
  schema?: object
  when?: object
  inputPhase?: string
}
interface Card {
  theaters?: Theater[]
}

const HOLE = /\{\{\s*(?:\/[^{}\s]+|(?:state|lore|meta|derived)\.[^{}\s]+)\s*\}\}/

const picks = (node: unknown): boolean =>
  typeof node === "object" &&
  node !== null &&
  (("x-catalog" in node && typeof node["x-catalog"] === "string") || Object.values(node).some(picks))

const readsState = (t: Theater) => t.when !== undefined || picks(t.schema) || HOLE.test(t.text ?? "")

/** Six bridge requests with the transaction's own two, as v51's: setup, one read, one insert, then everything moves. A
 *  theater that reads no state is left unsaid, so a card with none of the others keeps the revision it had. */
export function migrateTheaterPhase(db: Database) {
  db.exec("create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));")
  const moved = db
    .query<{ kind: "card" | "blob"; key: string; body: string }, []>(cardBodies("theaters"))
    .all()
    .flatMap(({ kind, key, body }) => {
      const card = JSON.parse(body) as Card
      if (!card.theaters?.some(readsState)) return []
      const theaters = card.theaters.map((t) => (readsState(t) ? { ...t, inputPhase: "postState" } : t))
      const next = { ...card, theaters }
      return [{ kind, was: key, ...(kind === "card" ? { body: JSON.stringify(next) } : checkpointObject(next)) }]
    })
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))
  db.exec(`${MOVE_CARDS}
    delete from blob where hash in (select was from moved where kind='blob') and ${unreachableV47};
    drop table moved;`)
}
