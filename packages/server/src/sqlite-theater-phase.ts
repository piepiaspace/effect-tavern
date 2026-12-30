// v52: a card's theater that reads the state says it is written after record, and a writing pack's reads none. What a node
// names in its text alone is told apart from what its records name (sqlite-media.ts), and a story may say which roles make
// its media. Keep the test of what reads the state, and the roles a pack can name, here as v52 had them: neither the
// current decoders nor a later placeholder decides what this step writes.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { MEDIA_AGENTS_COLUMN } from "./sqlite-conversations.ts"
import { LEGACY_NODE_MEDIA_SQL } from "./sqlite-media.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

interface Theater {
  text?: string
  schema?: object
  when?: object
  agentRef?: string
  inputPhase?: string
}
interface Asset {
  theaters?: Theater[]
}

const HOLE = /\{\{\s*(?:\/[^{}\s]+|(?:state|lore|meta|derived)\.[^{}\s]+)\s*\}\}/
const PACK_WRITERS = new Set(["builtin:worldkeeper", "builtin:sweep"])

const picks = (node: unknown): boolean =>
  typeof node === "object" &&
  node !== null &&
  (("x-catalog" in node && typeof node["x-catalog"] === "string") || Object.values(node).some(picks))

const readsState = (t: Theater) => t.when !== undefined || picks(t.schema) || HOLE.test(t.text ?? "")

const ofCard = (card: Asset): Asset | undefined =>
  card.theaters?.some(readsState)
    ? { ...card, theaters: card.theaters.map((t) => (readsState(t) ? { ...t, inputPhase: "postState" } : t)) }
    : undefined

const unpicked = (node: unknown): unknown =>
  Array.isArray(node)
    ? node.map(unpicked)
    : typeof node === "object" && node !== null
      ? Object.fromEntries(
          Object.entries(node).flatMap(([key, v]) =>
            key === "x-catalog" && typeof v === "string" ? [] : [[key, unpicked(v)]],
          ),
        )
      : node

const stranger = (t: Theater) => t.agentRef !== undefined && !PACK_WRITERS.has(t.agentRef)

/** A pack's theater stands without what it read of a card: a placeholder goes from its words, a pick is a word of the
 *  model's own, and a role no pack can count on gives way to the one that writes for all. */
const ofPack = (pack: Asset): Asset | undefined =>
  pack.theaters?.some((t) => readsState(t) || stranger(t))
    ? {
        ...pack,
        theaters: pack.theaters.map((theater) => {
          const { when: _when, agentRef, ...t } = theater
          return {
            ...t,
            ...(agentRef !== undefined && !stranger(theater) && { agentRef }),
            ...(t.text !== undefined && { text: t.text.replace(new RegExp(HOLE, "g"), "") }),
            ...(t.schema && { schema: unpicked(t.schema) as object }),
          }
        }),
      }
    : undefined

/** Every body a pack is kept in: its row, and each revision an anchor or a receipt holds. */
const PACK_BODIES = `
    select 'pack' as kind, id as key, json as body from pack where instr(json,'"theaters"')
    union all select 'packBlob', hash, body from blob where hash in (
      select hash from anchor where kind='pack'
      union select before_hash from mutation_receipt where target_kind='pack'
      union select after_hash from mutation_receipt where target_kind='pack'
    ) and instr(body,'"theaters"')`

const move = (table: string, column: string, filter: string) =>
  `update ${table} set ${column}=m.hash from moved m where m.kind='packBlob' and m.was=${table}.${column} and ${filter};`
const MOVE_PACKS = `
    update pack set json=m.body from moved m where m.kind='pack' and m.was=pack.id;
    insert or ignore into blob(hash,encoding,body,byte_len,created_at)
      select m.hash,b.encoding,m.body,length(cast(m.body as blob)),b.created_at
      from moved m join blob b on b.hash=m.was where m.kind='packBlob';
    ${move("anchor", "hash", "anchor.kind='pack'")}
    ${move("mutation_receipt", "before_hash", "target_kind='pack'")}
    ${move("mutation_receipt", "after_hash", "target_kind='pack'")}`

/** Six bridge requests with the transaction's own two, as v51's: setup, one read, one insert, then everything moves. A
 *  theater that reads no state is left unsaid, so a card with none of the others keeps the revision it had. */
export function migrateTheaterPhase(db: Database) {
  db.exec(`alter table story add column ${MEDIA_AGENTS_COLUMN};
    ${LEGACY_NODE_MEDIA_SQL}
    insert into legacy_node_media(story,node,hash) select story,node,hash from node_media;
    delete from node_media;
    create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));`)
  const moved = db
    .query<{ kind: "card" | "blob" | "pack" | "packBlob"; key: string; body: string }, []>(
      `${cardBodies("theaters")} union all ${PACK_BODIES}`,
    )
    .all()
    .flatMap(({ kind, key, body }) => {
      const next = (kind === "pack" || kind === "packBlob" ? ofPack : ofCard)(JSON.parse(body) as Asset)
      if (!next) return []
      const row = kind === "card" || kind === "pack"
      return [{ kind, was: key, ...(row ? { body: JSON.stringify(next) } : checkpointObject(next)) }]
    })
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))
  db.exec(`${MOVE_CARDS}${MOVE_PACKS}
    delete from blob where hash in (select was from moved where kind in ('blob','packBlob')) and ${unreachableV47};
    drop table moved;`)
}
