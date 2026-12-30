// v52 (#391): the four roles that ship are all there are. A card's companions, what was set on them and a theater's choice
// of writer go. A card's theater that reads the state says it is written after record, and a writing pack's reads none.
// Keep the test of what reads the state here as v52 had it: neither the current decoders nor a later placeholder decides
// what this step writes.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { AGENT_ROLE_SQL, cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

interface Theater {
  text?: string
  schema?: object
  when?: object
  agentRef?: string
  inputPhase?: string
}
interface Asset {
  agents?: unknown[]
  theaters?: Theater[]
}

const HOLE = /\{\{\s*(?:\/[^{}\s]+|(?:state|lore|meta|derived)\.[^{}\s]+)\s*\}\}/

const picks = (node: unknown): boolean =>
  typeof node === "object" &&
  node !== null &&
  (("x-catalog" in node && typeof node["x-catalog"] === "string") || Object.values(node).some(picks))

const readsState = (t: Theater) => t.when !== undefined || picks(t.schema) || HOLE.test(t.text ?? "")
const moves = (t: Theater) => readsState(t) || t.agentRef !== undefined

const ofCard = ({ agents, ...card }: Asset): Asset | undefined => {
  if (!agents && !card.theaters?.some(moves)) return undefined
  const theaters = card.theaters?.map(({ agentRef: _agentRef, ...t }) =>
    readsState(t) ? { ...t, inputPhase: "postState" } : t,
  )
  return { ...card, ...(theaters && { theaters }) }
}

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

/** A pack's theater stands without what it read of a card: a placeholder goes from its words, and a pick is a word of the
 *  model's own. */
const ofPack = (pack: Asset): Asset | undefined =>
  pack.theaters?.some(moves)
    ? {
        ...pack,
        theaters: pack.theaters.map(({ when: _when, agentRef: _agentRef, ...t }) => ({
          ...t,
          ...(t.text !== undefined && { text: t.text.replace(new RegExp(HOLE, "g"), "") }),
          ...(t.schema && { schema: unpicked(t.schema) as object }),
        })),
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

/** What was set on the four roles, by id. Sweep writes no theater now: what was set for that work goes, with its one tool
 *  pack, and so does every receipt that would put a gone role or work back. */
const ROLES = `
    drop trigger card_agents_changed;
    drop trigger card_agents_removed;
    create temp table kept as select role, case role when 'builtin:sweep'
        then json_remove(json,'$.works.product','$.packs') else json end as json
      from agent_role where card='' and role in ('builtin:narrator','builtin:worldkeeper','builtin:author','builtin:sweep');
    update kept set json=json_remove(json,'$.works') where json_extract(json,'$.works')='{}';
    drop table agent_role;
    ${AGENT_ROLE_SQL}
    insert into agent_role(role,json) select role,json from kept where json<>'{}';
    drop table kept;
    delete from mutation_receipt where target_kind='agent'
      and target_id not in ('builtin:narrator','builtin:worldkeeper','builtin:author');`

/** Six bridge requests with the transaction's own two, as v51's: setup, one read, one insert, then everything moves. A
 *  theater that reads no state is left unsaid, so a card with nothing to change keeps the revision it had. */
export function migrateTheaterPhase(db: Database) {
  db.exec(`${ROLES}
    create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));`)
  const moved = db
    .query<{ kind: "card" | "blob" | "pack" | "packBlob"; key: string; body: string }, []>(
      `${cardBodies("theaters", "agents")} union all ${PACK_BODIES}`,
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
