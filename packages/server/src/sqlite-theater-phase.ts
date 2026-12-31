// v52 (#391): the four roles that ship are all there are. A card's companions, what was set on them and a theater's choice
// of writer go. A card's theater that reads the state says it is written after record, and a writing pack's reads none.
// Per-story choices move onto `story.choices` (dropping `story.yields`, `story.policy`, `local.names`, `local.persona`).
// Keep the test of what reads the state here as v52 had it: neither the current decoders nor a later placeholder decides
// what this step writes.
import type { Database } from "bun:sqlite"
import { PALETTE_TAGS } from "@effect-tavern/runtime/src/palette.ts"
import { checkpointObject } from "./checkpoint.ts"
import { AGENT_ROLE_SQL, cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { STORY_INDEXES_SQL, storyTableSql } from "./sqlite-conversations.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

interface Theater {
  id?: string
  text?: string
  schema?: object
  when?: object
  on?: boolean
  trigger?: string
  agentRef?: string
  inputPhase?: string
}
interface PackEntryRow {
  id?: string
  tag?: string
  enabled?: boolean
}
interface Asset {
  agents?: unknown[]
  theaters?: Theater[]
  entries?: PackEntryRow[]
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
 *  model's own. A theater left with neither non-empty text nor schema is dropped so checkTheater never fails on it. */
const ofPack = (pack: Asset): Asset | undefined => {
  if (!pack.theaters?.some(moves)) return undefined
  const theaters = pack.theaters
    .map(({ when: _when, agentRef: _agentRef, ...t }) => ({
      ...t,
      ...(t.text !== undefined && { text: t.text.replace(new RegExp(HOLE, "g"), "") }),
      ...(t.schema && { schema: unpicked(t.schema) as object }),
    }))
    .filter((t) => Boolean(t.text?.trim() || t.schema))
  const { theaters: _old, ...rest } = pack
  return theaters.length ? { ...rest, theaters } : rest
}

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

const modeOf = (t: Theater): "auto" | "manual" | "off" =>
  t.on === false ? "off" : t.trigger === "demand" ? "manual" : "auto"

const paletteOf = (entries: readonly PackEntryRow[] | undefined): Record<string, string | null> => {
  const out: Record<string, string | null> = {}
  const list = entries ?? []
  for (const tag of PALETTE_TAGS) {
    const group = list.filter((e) => e.tag === tag && typeof e.id === "string")
    if (!group.length) continue
    const active = group.find((e) => e.enabled !== false)
    out[tag] = active?.id ?? null
  }
  return out
}

const cleanNames = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k !== "user" && typeof v === "string") out[k] = v
  }
  return out
}

/** Fixed number of bridge statements whatever the library holds: setup, card/pack/role rewrite, single-query read of
 *  story/card/pack/local state, bulk insert of StoryChoices, `story` rebuild (preserving `sqlite_sequence` and
 *  indexes), and `local` cleanup. */
export function migrateTheaterPhase(db: Database) {
  db.exec(`${ROLES}
    create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));
    create temp table _story_choices(id integer primary key, persona text, choices text not null);`)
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

  // Snapshot StoryChoices for every existing story row in one fixed read + one bulk write. Each list goes through
  // `json()`: what a subquery answers is plain text to the app's SQLite, and would land in the object as a string.
  const snapRow = db
    .query<{ snap: string }, []>(
      `select json_object(
        'cards', json((select json_group_array(json_object(
          'id', id,
          'hasPersona', case when trim(coalesce(json_extract(json,'$.persona.name'),''))!=''
            or trim(coalesce(json_extract(json,'$.persona.text'),''))!='' then 1 else 0 end,
          'theaters', json_extract(json,'$.theaters')
        )) from card)),
        'packs', json((select json_group_array(json_object(
          'id', id,
          'entries', json_extract(json,'$.entries'),
          'theaters', json_extract(json,'$.theaters')
        )) from pack)),
        'locals', json((select json_group_array(json_object(
          'card', card,
          'names', json_extract(json,'$.names')
        )) from local where json_type(json,'$.names') = 'object')),
        'personas', json((select json_group_array(id) from persona)),
        'stories', json((select json_group_array(json_object(
          'id', id, 'card', card, 'persona', persona, 'yields', yields, 'pack', pack
        )) from story where kind = 'story')),
        'seq', (select seq from sqlite_sequence where name = 'story')
      ) as snap`,
    )
    .get()!
  const snap = JSON.parse(snapRow.snap) as {
    cards: { id: string; hasPersona: number; theaters: Theater[] | null }[]
    packs: { id: string; entries: PackEntryRow[] | null; theaters: Theater[] | null }[]
    locals: { card: string; names: unknown }[]
    personas: string[]
    stories: { id: number; card: string; persona: string | null; yields: number; pack: string | null }[]
    seq: number | null
  }

  const cardsById = new Map(
    snap.cards.map((c) => [c.id, { hasPersona: c.hasPersona === 1, theaters: c.theaters ?? [] }]),
  )
  const packsById = new Map(snap.packs.map((p) => [p.id, { entries: p.entries ?? [], theaters: p.theaters ?? [] }]))
  const namesByCard = new Map(snap.locals.map((l) => [l.card, cleanNames(l.names)]))
  const personaIds = new Set(snap.personas)

  const migratedStories = snap.stories.map((s) => {
    const cardInfo = cardsById.get(s.card)
    const hasCardP = cardInfo?.hasPersona ?? false
    const packInfo = s.pack != null ? packsById.get(s.pack) : undefined
    const alivePersona = s.persona != null && personaIds.has(s.persona) ? s.persona : null
    const personaChoice =
      s.persona === null
        ? s.yields === 1 && hasCardP
          ? { kind: "card" as const }
          : { kind: "none" as const }
        : s.yields === 1 && hasCardP
          ? { kind: "card" as const }
          : alivePersona !== null
            ? { kind: "persona" as const, id: alivePersona }
            : hasCardP
              ? { kind: "card" as const }
              : { kind: "none" as const }
    const nextPersona = personaChoice.kind === "persona" ? personaChoice.id : null
    const products: Record<string, "auto" | "manual" | "off"> = {}
    for (const t of cardInfo?.theaters ?? []) {
      if (typeof t.id === "string") products[`card:${t.id}`] = modeOf(t)
    }
    if (s.pack != null && packInfo) {
      for (const t of packInfo.theaters) {
        if (typeof t.id === "string") products[`${s.pack}:${t.id}`] = modeOf(t)
      }
    }
    const choices = {
      persona: personaChoice,
      names: namesByCard.get(s.card) ?? {},
      palette: packInfo ? paletteOf(packInfo.entries) : {},
      products,
    }
    return { id: s.id, persona: nextPersona, choices: JSON.stringify(choices) }
  })

  db.query(
    `insert into _story_choices (id, persona, choices)
       select json_extract(value, '$.id'), json_extract(value, '$.persona'), json_extract(value, '$.choices')
       from json_each(?)`,
  ).run(JSON.stringify(migratedStories))
  const mark = Number.isSafeInteger(snap.seq) ? snap.seq! : 0
  db.exec(`${storyTableSql("story_v52")};
    insert into story_v52 (id, kind, card, title, head, next, updated, starred, persona, pack, choices, turns, last_input, first_input)
      select s.id, 'story', s.card, s.title, s.head, s.next, s.updated, s.starred, sc.persona, s.pack, sc.choices, s.turns, s.last_input, s.first_input
      from story s join _story_choices sc on sc.id = s.id
      where s.kind = 'story';
    insert into story_v52 (id, kind, card, title, head, next, updated, starred, persona, pack, choices, turns, last_input, first_input, chat, chat_grant)
      select id, 'chat', null, title, head, next, updated, starred, null, null, null, turns, last_input, first_input, chat, chat_grant
      from story where kind = 'chat';
    drop table story;
    alter table story_v52 rename to story;
    ${STORY_INDEXES_SQL};
    delete from sqlite_sequence where name = 'story';
    insert into sqlite_sequence (name, seq) select 'story', max(coalesce(max(id), 0), ${mark}) from story;
    drop table _story_choices;
    update local set json = json_remove(json, '$.names', '$.persona')
      where json_type(json, '$.names') is not null or json_type(json, '$.persona') is not null;
    delete from local where not exists (select 1 from json_each(local.json) where key not in ('id', 'name', 'card'));`)
}
