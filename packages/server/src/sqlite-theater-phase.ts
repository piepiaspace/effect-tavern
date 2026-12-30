// v52 stamps `postState` on a card's theaters that read the state. v53 cleans a writing pack's theaters of what no pack
// has, parts what a node names in its text alone from what its records name (sqlite-media.ts), gives a story its
// `media_agents` column, and stamps `itemId` on any `generatedMedia` written at v52. Keep the frozen tests here as
// those steps had them: neither the current decoders nor a later placeholder decides what these steps write.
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
interface MediaItem {
  itemId?: string
  hash?: string
}
interface TurnNode {
  generatedMedia?: {
    illustrations?: MediaItem[]
    audio?: MediaItem[]
  }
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

const ofNode = (story: string, id: number, turn: TurnNode): { next?: TurnNode; hashes: string[] } => {
  const gm = turn.generatedMedia
  if (!gm) return { hashes: [] }
  let n = 0
  let changed = false
  const stamp = (list: MediaItem[] | undefined) =>
    list?.map((m) => {
      const itemId = m.itemId || `v52-${story}-${id}-${++n}`
      if (!m.itemId) changed = true
      return m.itemId ? m : { ...m, itemId }
    })
  const illustrations = stamp(gm.illustrations)
  const audio = stamp(gm.audio)
  const hashes = [...(illustrations ?? []), ...(audio ?? [])].flatMap((m) =>
    typeof m.hash === "string" ? [m.hash] : [],
  )
  return {
    ...(changed
      ? {
          next: {
            ...turn,
            generatedMedia: {
              ...gm,
              ...(illustrations && { illustrations }),
              ...(audio && { audio }),
            },
          },
        }
      : {}),
    hashes: [...new Set(hashes)],
  }
}

/** Every body a pack is kept in: its row, and each revision an anchor or a receipt holds. */
const PACK_BODIES = `
    select 'pack' as kind, id as key, 0 as node, json as body from pack where instr(json,'"theaters"')
    union all select 'packBlob', hash, 0, body from blob where hash in (
      select hash from anchor where kind='pack'
      union select before_hash from mutation_receipt where target_kind='pack'
      union select after_hash from mutation_receipt where target_kind='pack'
    ) and instr(body,'"theaters"')
    union all select 'node', cast(story as text), id, json from node where instr(json,'"generatedMedia"')`

const move = (table: string, column: string, filter: string) =>
  `update ${table} set ${column}=m.hash from moved m where m.kind='packBlob' and m.was=${table}.${column} and ${filter};`
const MOVE_PACKS = `
    update pack set json=m.body from moved m where m.kind='pack' and m.was=pack.id;
    insert or ignore into blob(hash,encoding,body,byte_len,created_at)
      select m.hash,b.encoding,m.body,length(cast(m.body as blob)),b.created_at
      from moved m join blob b on b.hash=m.was where m.kind='packBlob';
    ${move("anchor", "hash", "anchor.kind='pack'")}
    ${move("mutation_receipt", "before_hash", "target_kind='pack'")}
    ${move("mutation_receipt", "after_hash", "target_kind='pack'")}
    update node set json=m.body from moved m
      where m.kind='node' and node.story=cast(m.was as integer) and node.id=m.node;
    insert or ignore into node_media(story,node,hash)
      select cast(m.was as integer), m.node, h.value
      from moved m, json_each(m.hash) h
      join media_blob mb on mb.hash=h.value
      where m.kind='nodeMedia';
    delete from legacy_node_media
      where exists (
        select 1 from node_media nm
        where nm.story=legacy_node_media.story and nm.node=legacy_node_media.node and nm.hash=legacy_node_media.hash
      );`

/** v51 -> v52: six bridge requests with the transaction's own two, as v51's. */
export function migrateTheaterPhase(db: Database) {
  db.exec("create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));")
  const moved = db
    .query<{ kind: "card" | "blob"; key: string; body: string }, []>(cardBodies("theaters"))
    .all()
    .flatMap(({ kind, key, body }) => {
      const next = ofCard(JSON.parse(body) as Asset)
      if (!next) return []
      return [{ kind, was: key, ...(kind === "card" ? { body: JSON.stringify(next) } : checkpointObject(next)) }]
    })
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))
  db.exec(`${MOVE_CARDS}
    delete from blob where hash in (select was from moved where kind='blob') and ${unreachableV47};
    drop table moved;`)
}

/** v52 -> v53: six bridge requests with the transaction's own two; safe on both v51->v52->v53 and existing v52 dev DBs. */
export function migrateCompanionMedia(db: Database) {
  db.exec(`alter table story add column ${MEDIA_AGENTS_COLUMN};
    ${LEGACY_NODE_MEDIA_SQL}
    insert into legacy_node_media(story,node,hash) select story,node,hash from node_media;
    delete from node_media;
    create temp table moved(kind text, was text, node integer, body text, hash text, primary key(kind,was,node));`)
  type MovedRow = { kind: string; was: string; node: number; body?: string; hash?: string }
  const moved: MovedRow[] = db
    .query<{ kind: "pack" | "packBlob" | "node"; key: string; node: number; body: string }, []>(PACK_BODIES)
    .all()
    .flatMap(({ kind, key, node, body }): MovedRow[] => {
      if (kind === "node") {
        const { next, hashes } = ofNode(key, node, JSON.parse(body) as TurnNode)
        return [
          ...(next ? [{ kind: "node", was: key, node, body: JSON.stringify(next) }] : []),
          ...(hashes.length ? [{ kind: "nodeMedia", was: key, node, hash: JSON.stringify(hashes) }] : []),
        ]
      }
      const next = ofPack(JSON.parse(body) as Asset)
      if (!next) return []
      return [
        { kind, was: key, node: 0, ...(kind === "pack" ? { body: JSON.stringify(next) } : checkpointObject(next)) },
      ]
    })
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'node', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))
  db.exec(`${MOVE_PACKS}
    delete from blob where hash in (select was from moved where kind='packBlob') and ${unreachableV47};
    drop table moved;`)
}
