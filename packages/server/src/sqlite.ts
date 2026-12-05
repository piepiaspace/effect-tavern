import {
  CardId,
  DepotId,
  HatId,
  NodeId,
  PackId,
  PersonaId,
  ProductId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { InvalidRequest } from "./errors.ts"
// The install's library: one SQLite file through `bun:sqlite` (built into Bun), used as a
// document store: a row is an id and a JSON column, trace rows share long text through blob references. The asset tables mirror the types. `pack`: the
// player's writing packs (runtime layer.ts `Layer`), mounted per card by `local.mounts`; `pack_default`: one row or none,
// the pack every card stands on below itself (layer.ts `Rows.defaultPack`). `local`: one row a card, the player on that card (`Local`).
// `persona`: named frame fragments, the player's own (who they are in the fiction; a card still gives a
// default in its frame; a story names the one in force on it, `story.persona`). `hat`: the player's hats (runtime fragment.ts `Hat`), worn where the routing puts it. `secret`:
// the key vault (provider providers.ts `Secret`), the only table holding key material; `provider`: the player's model
// providers, each naming a secret by id; `routing`: one row, which (provider, model) each stage runs on; `names`: one row,
// the model-name table last fetched from models.dev and its ETag (names.ts). Export of cards
// and stories never reads the three. `card`: the install's cards, every one of them (shelf.ts): a Card as a file, the
// workshop or a card library gave it, its `origin` beside it; what the json holds is decoded by the caller. `depot`: the
// card libraries the install knows, by location (depot.ts); their cards are not here until one is taken.
// `story`: one log tree of a card, with the log's head and next beside it so an id never comes back after a drop. `node`: a
// Turn per row, appended by the store's write. `call`: a node's `call` events (the Inspector's trace), appended when the
// node lands or is amended, gone with the node, and kept for a story's last `traced` nodes only. The runtime never sees SQL: `store(story)` is log.ts's Store, whose
// write is one Change in one transaction. Cards and personas travel as JSON files; the library is the install's own.
// Only what has a caller is here: the rest of the tables get their reads and writes with the endpoint that needs them.
// Unversioned libraries upgrade atomically to user_version=1 (`rebase`), then every library walks `steps` to the latest;
// an open at the latest version skips all of it. `decision`: one row, the decision model's connection. `persona_default`:
// one row or none, the persona a new story takes when its card leaves the pick to the install.
// A column added after a library was made (`story.starred`, `story.persona`) is added to it on open (`migrate`): the schema's create is
// for a fresh file. The `player` table of a library from before layer.ts goes once, on open (`fromPlayer`), and so does a `base` row (`foldIn`). The stories' search (`stories.search`) walks each story's line and reads the player's lines and
// the prose with `instr`, enough for a phone's stories. A story listing, search or batch delete takes a card as an optional
// filter: absent, every card's. Ceilings: an FTS5 index over nodes once a
// library holds hundreds of long stories; sync between two installs (the Android copy is a copy of this file).
import type {
  CardRow,
  DepotRow,
  Hit,
  Origin,
  Persona,
  StoredStory as StoryRow,
} from "@effect-tavern/runtime/src/library.ts"
export type { StoredStory as StoryRow, Hit, Persona } from "@effect-tavern/runtime/src/library.ts"
import type { Names } from "@effect-tavern/provider/src/names.ts"
import type { Provider, Secret } from "@effect-tavern/provider/src/providers.ts"
import {
  STORY_LIST,
  STORY_LIST_BY_CARD,
  STORY_LIST_BY_CARD_AND_ID,
  STORY_LIST_BY_ID,
  STORY_ROW,
  gcHashesSteps,
  gcSteps,
} from "./sqlite-queries.ts"
export { STORY_ROW } from "./sqlite-queries.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { migrateStructuredPersona, migrateUnifiedEntries, type LegacyFragment } from "./sqlite-entries.ts"
import { migrateExclusivePalette, migratePackSelection, migrateStarterTags } from "./sqlite-pack-selection.ts"
import { migrateLocalAssembly, type OldPack, type LegacyProduct } from "./sqlite-writing.ts"
import {
  checkpointStore,
  migrateCheckpoints,
  upgradeCheckpointDates,
  anchorSteps,
  initialAnchor,
} from "./sqlite-checkpoints.ts"

import { storyCalls } from "./sqlite-calls.ts"
import {
  objects,
  packRow,
  personaRow,
  storyHead,
  storyRow,
  viewRows,
  type StoryHead,
  type ViewRows,
} from "./sqlite-view.ts"
export type { StoryHead, ViewRows } from "./sqlite-view.ts"
export { traced } from "./sqlite-calls.ts"
import { editPacks, writeLocal, localValue, patchStory, useCardPack, newStory, packSteps } from "./sqlite-pack-edits.ts"
import { batch, run, rows, type Step } from "./sqlite-batch.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { type Layer, type Local } from "@effect-tavern/runtime/src/layer.ts"

import { legacyStarter } from "./sqlite-starter.ts"
import type { Change, Log, Noded, Snapshot, Store } from "@effect-tavern/runtime/src/log.ts"
import type { Filed } from "@effect-tavern/runtime/src/session.ts"
import type { Facets } from "@effect-tavern/runtime/src/assembly.ts"
import { Database } from "bun:sqlite"

const storyColumns =
  "id integer primary key autoincrement, card text not null, title text, head integer, next integer not null default 0, updated integer not null, starred integer not null default 0, persona text"
const schema = `
create table if not exists persona (id text primary key, name text not null, json text not null);
create table if not exists hat (id text primary key, name text not null, json text not null);
create table if not exists pack (id text primary key, name text not null, json text not null);
create table if not exists local (card text primary key, json text not null);
create table if not exists secret (id text primary key, name text not null, json text not null);
create table if not exists provider (id text primary key, name text not null, json text not null);
create table if not exists routing (id integer primary key check (id = 1), json text not null);
create table if not exists names (id integer primary key check (id = 1), etag text, json text not null);
create table if not exists card (id text primary key, title text not null, json text not null, updated integer not null, summary text, facets text);
create table if not exists story (${storyColumns});
create table if not exists node (story integer not null references story (id) on delete cascade, id integer not null,
  parent integer, json text not null, primary key (story, id));
create table if not exists call (seq integer primary key autoincrement, story integer not null, node integer not null,
  json text not null, foreign key (story, node) references node (story, id) on delete cascade);
create index if not exists call_node on call (story, node);
`
/** Columns added to a table after libraries were made with it, applied once to an unversioned library when the table lacks it. */
const migrations: readonly { table: string; column: string; add: string }[] = [
  { table: "story", column: "starred", add: "alter table story add column starred integer not null default 0" },
  // the card's pick (the old player row's `persona[card]`) as it stood copied in, so a running story keeps its persona on
  // upgrade; the fresh schema has no `player` table, so a file that never had one gets an empty one here, and `open` drops it
  {
    table: "story",
    column: "persona",
    add: `create table if not exists player (id integer primary key check (id = 1), json text not null);
      alter table story add column persona text;
      update story set persona = (select p.value from player, json_each(player.json, '$.persona') p where p.key = story.card);`,
  },
  { table: "card", column: "summary", add: "alter table card add column summary text" },
  { table: "card", column: "facets", add: "alter table card add column facets text" },
]
type Row = Record<string, unknown>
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
    "insert or replace into card (id,title,json,updated,summary,facets,origin) values (?,?,?,?,?,?,?)",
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
const packListMarkedSql =
  "select p.id, p.name, p.json, case when d.pack = p.id then 1 else 0 end as is_default from pack p left join pack_default d on d.id = 1 order by p.name, p.id"
const personaListMarkedSql =
  "select p.id, p.name, p.json, case when d.persona = p.id then 1 else 0 end as is_default from persona p left join persona_default d on d.id = 1 order by p.name, p.id"
const hatListSql = "select id, name, json from hat order by name, id"
const markedPackRow = (r: Row): Layer & { default?: true } =>
  r["is_default"] ? { ...packRow(r), default: true } : packRow(r)
const markedPersonaRow = (r: Row): Persona => (r["is_default"] ? { ...personaRow(r), default: true } : personaRow(r))
const hatRow = (r: Row): Hat => ({
  ...(JSON.parse(r["json"] as string) as Hat),
  id: HatId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
})
const cardRow = (r: Row): CardRow => ({
  id: CardId.make(r["id"] as string, { disableChecks: true }),
  title: r["title"] as string,
  ...(r["summary"] ? { summary: r["summary"] as string } : {}),
  ...(r["facets"] ? { facets: JSON.parse(r["facets"] as string) as Facets } : {}),
  origin: r["origin"] ? (JSON.parse(r["origin"] as string) as Origin) : { via: "file" },
})
const set = <V>(k: string, v: V | undefined) => (v === undefined || (Array.isArray(v) && !v.length) ? {} : { [k]: v })
/** The shape of the `player` row before layer.ts, as far as the one-shot below reads it. */
interface OldPlayer {
  writing?: Record<string, unknown> & { lexicon?: unknown[] }
  global?: { mode?: string }[]
  forCard?: Record<string, { mode?: string }[]>
  persona?: Record<string, string>
  packs?: Record<string, string[]>
  names?: Record<string, Record<string, string>>
  tags?: Record<string, string[]>
  defaults?: { global?: string; forCard?: string }
  asks?: { id: string; text?: string }[]
  products?: Record<string, boolean>
  theaters?: { id: string }[]
  snippets?: unknown[]
  format?: unknown[]
}
/** A row as stored before #239: its questions to the model (`asks`) beside it. */
type Asked = Partial<OldPack> & {
  fragments?: readonly LegacyFragment[]
  asks?: readonly { id: string; text?: string }[]
}
/** The old row as the new rows. Global → the harness overlay (`defaultPack` folds it into the default pack), per-card
 *  maps → a local row per card. What a default mode said is written on the fragment. The product toggles go on the
 *  overlay and on each local row: a toggle was the last word over a pack's 小剧场, and only a rank above the packs still is. */
const fromPlayer = (p: OldPlayer): { overlay: Asked; locals: Local[] } => {
  const { lexicon, ...switches } = p.writing ?? {}
  const toggles = Object.entries(p.products ?? {}).map(([id, on]) => ({ id, on }))
  const moded = (fs: readonly { mode?: string }[] | undefined, mode: string | undefined) =>
    fs?.map((f) => ({ ...f, ...((f.mode ?? mode) && { mode: f.mode ?? mode }) }))
  const overlay = {
    id: PackId.make("harness"),
    name: "内置",
    ...set("fragments", moded(p.global, p.defaults?.global ?? "yield")),
    ...(Object.keys(switches).length && { switches }),
    ...set(
      "asks",
      p.asks?.flatMap((a) => (a.text === undefined ? [] : [{ id: a.id, text: a.text }])),
    ),
    ...set("products", [...(p.theaters ?? []), ...toggles]),
    ...set("lexicon", lexicon),
    ...set("snippets", p.snippets),
    ...set("format", p.format),
  }
  const cards = new Set([p.forCard, p.persona, p.packs, p.names, p.tags].flatMap((m) => Object.keys(m ?? {})))
  const locals = [...cards].map((card) => ({
    id: "local",
    name: card,
    card: CardId.make(card),
    ...set("fragments", moded(p.forCard?.[card], p.defaults?.forCard)),
    ...set("products", toggles),
    ...set("names", p.names?.[card]),
    ...set("mounts", p.packs?.[card]),
    ...set("persona", p.persona?.[card]),
    ...set("tags", p.tags?.[card]),
  }))
  return { overlay, locals }
}
/** A row folded into the overlay: each list the overlay's first, the row's copy standing on a shared key (it was the higher
 *  rank), a product patch merged field by field. */
const foldIn = (o: Asked, r: Asked): Asked => {
  const list = <T>(a: readonly T[] = [], b: readonly T[] = [], key: (x: T) => unknown) => [
    ...new Map([...a, ...b].map((x) => [key(x), x])).values(),
  ]
  const products = new Map<string, LegacyProduct>()
  for (const p of [...(o.products ?? []), ...(r.products ?? [])]) products.set(p.id, { ...products.get(p.id), ...p })
  const switches = { ...o.switches, ...r.switches }
  const switchSentences = { ...o.switchSentences, ...r.switchSentences }
  const names = { ...o.names, ...r.names }
  return {
    ...set(
      "fragments",
      list(o.fragments, r.fragments, (x) => x.id),
    ),
    ...(Object.keys(switches).length && { switches }),
    ...(Object.keys(switchSentences).length && { switchSentences }),
    ...set(
      "asks",
      list(o.asks, r.asks, (x) => x.id),
    ),
    ...set("products", [...products.values()]),
    ...set(
      "entries",
      list(o.entries, r.entries, (x) => x.id),
    ),
    ...set(
      "lexicon",
      list(o.lexicon, r.lexicon, (x) => x.pattern),
    ),
    ...set(
      "snippets",
      list(o.snippets, r.snippets, (x) => x.name),
    ),
    ...set(
      "format",
      list(o.format, r.format, (x) => x.label),
    ),
    ...(Object.keys(names).length && { names }),
  }
}
const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)
/** Drop unrecognized reply part types on read so only `text` and `reasoning` enter runtime nodes. */
const known = <T>(n: T): T => {
  const reply = (n as { reply?: { type: string }[] }).reply
  return reply ? { ...n, reply: reply.filter((p) => p.type === "text" || p.type === "reasoning") } : n
}
/** A player's input as the node keeps it: the line, and a note to the narrator when one went with it. */
/** One story's row for the client: the player's name for it or none, whether it is starred, its persona (an id, or
 *  null if explicitly none or following the card), the turns on the head's
 *  line and the input of the last of them (what the manager previews), the time. */
/** A search hit on a story: the earliest turn on the head's line whose player line, note or prose holds the query
 *  (`turn` 0 is the greeting's prose), a snippet of that field around the first match, and how many nodes hit. */
/** ASCII case folded, exactly what SQLite's lower() does: the query and the text fold the same way on both sides,
 *  and a fold never changes a string's length (JS's toLowerCase can: İ becomes two code units), so an index found
 *  in the folded text is an index in the text. */
export const fold = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
/** A window of `text` around the first `q` (both folded), with ellipses where cut. */
const snippet = (text: string, q: string, before = 30, after = 90): string => {
  const i = fold(text).indexOf(q)
  if (i < 0) return text.slice(0, before + after)
  const start = Math.max(0, i - before)
  const end = Math.min(text.length, i + q.length + after)
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
}

/** A library stamped by a newer program than this one (`user_version` past `latest`): never opened, never downgraded. */
import { LibraryNewer } from "./errors.ts"
export { LibraryNewer } from "./errors.ts"
// One baseline for all previously unversioned libraries, not a reconstruction of historical releases.
const baseline = 1
/** A row's `product.<id>` asks as product patches (a text the row's own patch writes stands), its other asks gone: the
 *  harness's wording is code now (#239). */
const unasked = ({ asks, ...r }: Asked): Asked => {
  const products = new Map((r.products ?? []).map((p) => [p.id, p]))
  for (const a of asks ?? []) {
    const id = a.id.startsWith("product.") ? ProductId.make(a.id.slice("product.".length)) : undefined
    if (id === undefined || !a.text?.trim()) continue
    const p = products.get(id)
    if (p?.text === undefined) products.set(id, { ...p, id, text: a.text })
  }
  return { ...r, ...set("products", [...products.values()]) }
}
/** #239: no harness row. Every row's asks go (`unasked`); the overlay folds over the first-party pack into an ordinary
 *  pack the install stands on by default, or, with none, the first-party pack is seeded as that default. A fresh library
 *  walks this once at creation, so a player who later deletes every pack is never given one again. */
const defaultPack = (db: Database) => {
  db.exec("create table if not exists pack_default (id integer primary key check (id = 1), pack text not null)")
  for (const [table, key] of [
    ["pack", "id"],
    ["local", "card"],
  ] as const)
    for (const r of db
      .query(`select ${key} as key, json from ${table} where json_extract(json, '$.asks') is not null`)
      .all() as Row[])
      db.query(`update ${table} set json = ? where ${key} = ?`).run(
        JSON.stringify(unasked(parse<Asked>(r)!)),
        r["key"] as string,
      )
  const ids = new Set((db.query("select id from pack").all() as Row[]).map((r) => r["id"] as string))
  let id = "starter"
  for (let i = 2; ids.has(id); i++) id = `starter-${i}`
  const { name, ...starter } = legacyStarter
  const overlay = parse<Asked>(db.query("select json from pack where id = 'harness'").get() as Row | null)
  // The overlay's old slots already replaced these starter defaults before fragments became entries.
  const overridden = new Set(overlay?.fragments?.map((f) => f.id))
  const defaults = { ...starter, entries: starter.entries?.filter((e) => !overridden.has(e.id)) }
  db.query("insert into pack (id, name, json) values (?, ?, ?)").run(
    id,
    name,
    JSON.stringify(overlay ? foldIn(defaults, overlay) : starter),
  )
  db.query("delete from pack where id = 'harness'").run()
  db.query("insert or replace into pack_default (id, pack) values (1, ?)").run(id)
}
/** v18 (#308): a node keeps its stages' outcomes (runtime stage-state.ts), never progress. The settlement fields go in
 *  one step: a closed record that wrote something (changes, readout answers, products) is `stages.record` committed, a
 *  skipped or failed one keeps that (its error with it), a passage's status moves to `stages.passage`; a `pending` left
 *  by a crash is what it meant, nothing finished, and leaves no key. The old `end: "cap"` reads as an ordinary end. The
 *  rows' keys are untouched, so their calls stay theirs. One statement list, no per-row round trip (the app's /__db). */
const migrateTurnStages = `
update node set json = json_set(json, '$.end', 'end') where json_extract(json, '$.end') = 'cap';
update node set json = json_set(json, '$.stages', json(json_patch('{}', json_object(
  'record', json(case json_extract(json, '$.settlementStatus')
    when 'committed' then case when json_array_length(node.json, '$.changes') > 0
        or (select count(*) from json_each(node.json, '$.answers')) > 0
        or (select count(*) from json_each(node.json, '$.products')) > 0
      then '{"status":"committed"}' end
    when 'skipped' then '{"status":"skipped"}'
    when 'failed' then json_object('status', 'failed', 'error', json_extract(json, '$.settlementError'))
  end),
  'passage', json(case json_extract(json, '$.passageStatus')
    when 'committed' then '{"status":"committed"}'
    when 'skipped' then '{"status":"skipped"}'
    when 'failed' then json_object('status', 'failed', 'error', json_extract(json, '$.settlementError'))
  end)))))
  where json_extract(json, '$.settlementStatus') in ('committed', 'skipped', 'failed')
    or json_extract(json, '$.passageStatus') in ('committed', 'skipped', 'failed');
update node set json = json_remove(json, '$.stages') where json_extract(json, '$.stages') = '{}';
update node set json = json_remove(json, '$.settlementStatus', '$.settlementVersion', '$.settlementAttempt',
  '$.settlementError', '$.passageStatus')
  where json_type(json, '$.settlementStatus') is not null or json_type(json, '$.passageStatus') is not null;
`
const migrateStoryIndexesAndSummary = (db: Database) => {
  const cols = new Set((db.query("select name from pragma_table_info('story')").all() as Row[]).map((r) => r["name"]))
  if (!cols.has("turns")) db.exec("alter table story add column turns integer not null default 0")
  if (!cols.has("last_input")) db.exec("alter table story add column last_input text")
  db.exec(`
create index if not exists story_card_updated on story(card, updated desc, id desc);
create index if not exists story_updated_id on story(updated desc, id desc);
create index if not exists story_persona on story(persona);
create index if not exists story_pack on story(pack);
with recursive line(story, id, parent, text, note, invocations) as (
  select s.id, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke'))
    from story s join node n on n.story = s.id and n.id = s.head
  union all
  select l.story, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke'))
    from node n join line l on n.story = l.story and n.id = l.parent),
turns_calc as (
  select story, count(*) as turns, max(id) as last_id from line
    where text != '' or note is not null or invocations > 0 group by story)
update story set
  turns = coalesce((select t.turns from turns_calc t where t.story = story.id), 0),
  last_input = (select json_extract(n.json, '$.input') from turns_calc t join node n on n.story = story.id and n.id = t.last_id where t.story = story.id);
`)
}
// Step i upgrades a library at version baseline + i in one transaction.
const steps: readonly (string | ((db: Database) => void))[] = [
  // the decision model's connection (provider decision.ts), one row
  "create table if not exists decision (id integer primary key check (id = 1), json text not null)",
  // the install's default persona (a new story's when its card leaves the pick to it, library.ts `personaFor`), one row
  // or none; a persona's delete takes it with it
  "create table if not exists persona_default (id integer primary key check (id = 1), persona text not null)",
  // a story on the default by inheritance, not by a pick: its persona yields to the card's own (layer.ts `yields`)
  "alter table story add column yields integer not null default 0",
  // how a card reached the install (runtime library.ts `Origin`); a row from before reads as a file the player gave
  "alter table card add column origin text",
  // the card libraries the install knows (depot.ts): a name and a location, the cards themselves stay where they are
  "create table if not exists depot (id text primary key, name text not null, json text not null)",
  // the workshop's draft copies are gone (shelf.ts): it writes the card itself, so nothing reads this table
  "drop table if exists draft",
  "create table if not exists network (id integer primary key check (id = 1), json text not null)",
  defaultPack,
  migrateCheckpoints,
  upgradeCheckpointDates,
  migrateUnifiedEntries,
  migrateStructuredPersona,
  migrateLocalAssembly,
  migratePackSelection,
  migrateStarterTags,
  migrateExclusivePalette,
  migrateTurnStages,
  "update decision set json=json_set(json,'$.mode','native') where json_type(json,'$.mode') is null",
  migrateStoryIndexesAndSummary,
]
const latest = baseline + steps.length
const upgrade = (db: Database, version: number) => {
  if (version === latest) return
  if (version < baseline) rebase(db)
  for (let v = Math.max(version, baseline); v < latest;) {
    const step = steps[v - baseline]
    // v14 writes the tagged assets directly. Only databases already on the v15 preview need its repair.
    const next = v + (step === migratePackSelection ? 2 : 1)
    if (step === migrateCheckpoints && db.query("pragma auto_vacuum").values()[0][0] !== 2)
      db.exec("pragma auto_vacuum=incremental; vacuum")
    db.exec("begin immediate")
    try {
      if (typeof step === "string") db.exec(step)
      else step(db)
      db.exec(`pragma user_version = ${next}; commit`)
      v = next
    } catch (e) {
      db.exec("rollback")
      throw e
    }
  }
}
const rebase = (db: Database) => {
  // FK mode must change before BEGIN so rebuilding story cannot cascade-delete its nodes.
  db.exec("pragma foreign_keys = off; begin immediate;")
  try {
    const q = (sql: string) => db.query(sql)
    db.exec(schema)
    for (const m of migrations) {
      const has = (db.query(`select name from pragma_table_info(?)`).all(m.table) as Row[]).some(
        (r) => r["name"] === m.column,
      )
      if (!has) db.exec(m.add)
    }
    // A story table made before ids were `autoincrement` (#26) hands a deleted story's id to the next one made: the
    // client then took the placeholder for the story it was on and kept its reader. Rebuilt once, rows and ids kept: a
    // copy under the current definition, the old table dropped with foreign keys off (on, the drop's implicit delete
    // would cascade into every node), the copy renamed. The explicit ids seed sqlite_sequence.
    const made = (db.query("select sql from sqlite_master where type = 'table' and name = 'story'").get() as Row)["sql"]
    if (!/autoincrement/i.test(String(made))) {
      db.exec(`
        create table story_new (${storyColumns});
        insert into story_new (id, card, title, head, next, updated, starred, persona) select id, card, title, head, next, updated, starred, persona from story;
        drop table story;
        alter table story_new rename to story;`)
    }
    /** `r` over the stored overlay; no row when nothing is in it. */
    const intoOverlay = ({ id: _i, name: _n, ...r }: Asked) => {
      const had = parse<Asked>(q("select json from pack where id = 'harness'").get() as Row | null)
      const merged = foldIn(had ?? {}, r)
      if (Object.keys(merged).length)
        q("insert or replace into pack (id, name, json) values ('harness', '内置', ?)").run(JSON.stringify(merged))
    }
    // The player row of a library from before layer.ts, once, and the table with it. A pack row's `theaters` become its
    // product patches (`Pack` is a `Layer` now); an older `products` map, which turned nothing on, goes.
    if (q("select 1 from sqlite_master where type = 'table' and name = 'player'").get()) {
      const old = parse<OldPlayer>(q("select json from player where id = 1").get() as Row | null)
      for (const r of q("select id, json from pack").all() as Row[]) {
        const { theaters, products, ...rest } = parse<{ theaters?: unknown[]; products?: unknown }>(r)!
        const kept = [...(theaters ?? []), ...(Array.isArray(products) ? products : [])]
        q("update pack set json = ? where id = ?").run(
          JSON.stringify({ ...rest, ...(kept.length && { products: kept }) }),
          r["id"] as string,
        )
      }
      if (old) {
        const { overlay, locals } = fromPlayer(old)
        intoOverlay(overlay)
        for (const l of locals)
          q("insert or replace into local (card, json) values (?, ?)").run(l.card, JSON.stringify(l))
      }
      db.exec("drop table player")
    }
    // The `base` row, a rank of its own until #69 §十, once, into the overlay. It stood above the card, where a fragment with
    // no mode overrode; the overlay's default yields, so what it said is written down.
    const base = parse<Asked>(q("select json from pack where id = 'base'").get() as Row | null)
    if (base) {
      intoOverlay({
        ...base,
        ...set(
          "fragments",
          base.fragments?.map((f) => ({ ...f, mode: f.mode ?? "override" })),
        ),
      })
      q("delete from pack where id = 'base'").run()
    }
    // Nodes written before Step 2/3 lack settlementStatus, changes, deliveries and opportunities: upgrade once on open.
    const legacyNodes = q(
      "select story, id, json from node where json_extract(json, '$.reply') is not null and json_extract(json, '$.settlementStatus') is null",
    ).all() as Row[]
    if (legacyNodes.length) {
      for (const r of legacyNodes) {
        const n = parse<Record<string, unknown>>(r)!
        const changes: unknown[] = []
        const products: Record<string, unknown> = {}
        for (const [k, v] of Object.entries((n["products"] as Record<string, unknown> | undefined) ?? {})) {
          if (v && typeof v === "object" && !Array.isArray(v)) {
            changes.push({ kind: "replace", product: k, value: v })
          } else if (Array.isArray(v) && v.some((item) => item && typeof item === "object")) {
            v.forEach((item, idx) => {
              if (item && typeof item === "object" && !("$delete" in item))
                changes.push({
                  kind: "insert_entity",
                  collection: k,
                  entityId: `e_${r["id"] as number}_${idx + 1}`,
                  data: item,
                })
            })
          } else {
            products[k] = v
          }
        }
        const migrated = {
          ...n,
          products,
          changes: n["changes"] ?? changes,
          settlementStatus: n["settlementStatus"] ?? "committed",
          settlementVersion: n["settlementVersion"] ?? 0,
          deliveries: n["deliveries"] ?? [],
          opportunities: n["opportunities"] ?? [],
        }
        q("update node set json = ? where story = ? and id = ?").run(
          JSON.stringify(migrated),
          r["story"] as number,
          r["id"] as number,
        )
      }
    }
    db.exec(`pragma user_version = ${baseline}; commit;`)
  } catch (e) {
    db.exec("rollback")
    throw e
  } finally {
    db.exec("pragma foreign_keys = on")
  }
}

/** Open the SQLite store after its host has claimed the file. */
export const openSqlite = (file: string, onClose?: () => void) => {
  const db = new Database(file, { create: true, strict: true })
  try {
    const version = db.query<{ user_version: number }, []>("pragma user_version").get()!.user_version
    if (version > latest) throw new LibraryNewer({ version, supported: latest })
    if (version === 0) db.exec("pragma auto_vacuum=incremental")
    db.exec(
      "pragma journal_mode = wal; pragma synchronous = normal; pragma temp_store = memory; pragma busy_timeout = 5000; pragma foreign_keys = on;",
    )
    upgrade(db, version)
  } catch (e) {
    db.close()
    throw e
  }
  let closed = false
  const q = (sql: string) => db.query(sql)
  /** A table of named records: the json column holds the record without its id and name, the row's own columns. Listed
   *  by name, then id: `insert or replace` gives a rewritten row a new rowid, so ties must not fall to the scan order. */
  // Existing TEXT keys retain their spelling, including whitespace accepted by earlier versions.
  const named = <T extends { id: string; name: string }>(
    table: string,
    idSchema: { make: (s: string, options: { disableChecks: true }) => T["id"] },
  ) => ({
    list: (): T[] =>
      (q(`select id, name, json from ${table} order by name, id`).all() as Row[]).map(
        (r) =>
          ({
            ...parse<object>(r)!,
            id: idSchema.make(r["id"] as string, { disableChecks: true }),
            name: r["name"] as string,
          }) as T,
      ),
    get: (id: string): T | undefined => {
      const r = q(`select id, name, json from ${table} where id = ?`).get(id) as Row | null
      return r
        ? ({
            ...parse<object>(r)!,
            id: idSchema.make(r["id"] as string, { disableChecks: true }),
            name: r["name"] as string,
          } as T)
        : undefined
    },
    put: ({ id, name, ...rest }: T) =>
      void q(`insert or replace into ${table} (id, name, json) values (?, ?, ?)`).run(id, name, JSON.stringify(rest)),
    del: (id: T["id"]) => void q(`delete from ${table} where id = ?`).run(id),
  })
  const storySummary = <T extends Noded>(log: Log<T>): { turns: number; lastInput: string | null } => {
    let turns = 0
    let lastId = -1
    let lastInput: unknown = undefined
    for (
      let n = log.head === null ? undefined : log.nodes.get(log.head);
      n;
      n = n.parent === null ? undefined : log.nodes.get(n.parent)
    ) {
      const input = (n as { input?: { text?: unknown; note?: unknown; invoke?: unknown } }).input
      if (!input || typeof input !== "object") continue
      const isTurn =
        (typeof input.text === "string" && input.text !== "") ||
        (input.note !== undefined && input.note !== null) ||
        (Array.isArray(input.invoke) && input.invoke.length > 0)
      if (isTurn) {
        turns++
        if (n.id > lastId) {
          lastId = n.id
          lastInput = input
        }
      }
    }
    return { turns, lastInput: lastInput === undefined ? null : JSON.stringify(lastInput) }
  }
  const removeEmptyLocals = () =>
    run(
      "delete from local where not exists (select 1 from json_each(local.json) where key not in ('id','name','card'))",
    )
  const checkpoints = checkpointStore(db)
  const gc = (pages?: number) => void batch(db, gcSteps(pages))
  const removeAssetSteps = (kind: "card" | "hat" | "pack" | "persona", id: string, related: Step[] = []): Step[] => [
    ...related,
    run(`delete from ${kind} where id=?`, id),
    run("delete from checkpoint where entity_id=? and kind=?", id, kind),
    ...gcSteps(),
  ]
  const removeAsset = (kind: "card" | "hat" | "pack" | "persona", id: string, related: Step[] = []) => {
    batch(db, removeAssetSteps(kind, id, related))
  }
  const putNamedSteps = (kind: "hat" | "persona", id: string, name: string, json: string, value: unknown): Step[] => [
    ...initialAnchor(kind, id, checkpointObject(checkpointValue(kind, value))),
    run(`insert or replace into ${kind}(id,name,json) values(?,?,?)`, id, name, json),
  ]
  const putNamed = (kind: "hat" | "persona", id: string, name: string, json: string, value: unknown) => {
    batch(db, putNamedSteps(kind, id, name, json, value))
  }
  const personaDelRelated = (id: string): Step[] => [
    run("delete from persona_default where persona=?", id),
    run("update story set persona=null,yields=1 where persona=?", id),
    run("update local set json=json_remove(json,'$.persona') where json_extract(json,'$.persona')=?", id),
    removeEmptyLocals(),
  ]
  const packDelRelated = (id: string): Step[] => [
    run("delete from pack_default where pack=?", id),
    run("update story set pack=null where pack=?", id),
    run("update local set json=json_remove(json,'$.pack') where json_extract(json,'$.pack')=?", id),
    removeEmptyLocals(),
  ]
  const cardDelRelated = (id: string): Step[] => [
    run("delete from story where card=?", id),
    run("delete from local where card=?", id),
  ]
  return {
    checkpoints,
    gc,
    /** The file open: the one asked for, or this process's own when another process holds that one. */
    file,
    /** The player on each card, a row a card, decoded at the wire (serve.ts). */
    locals: {
      edit: writeLocal.bind(null, db),
      del: (card: string) => void q("delete from local where card=?").run(card),
      get: (card: string): Local | undefined =>
        parse<Local>(
          q(`select ${localValue} as json from local l left join card c on c.id=l.card where l.card=?`).get(
            card,
          ) as Row | null,
        ),
      list: (): Local[] =>
        (q(`select ${localValue} as json from local l left join card c on c.id=l.card`).all() as Row[]).map((r) =>
          parse<Local>(r)!,
        ),
      all: (): Record<string, Local> => {
        const out: Record<string, Local> = {}
        for (const r of q(
          `select c.id, ${localValue} as json from card c left join local l on l.card = c.id order by c.title`,
        ).all() as Row[]) {
          const id = CardId.make(r["id"] as string, { disableChecks: true })
          out[id] = parse<Local>(r) ?? { id: "local", name: id, card: id }
        }
        return out
      },
      put: (l: Local) =>
        void q("insert or replace into local (card, json) values (?, ?)").run(l.card, JSON.stringify(l)),
    },
    personas: {
      list: (): Persona[] => (q("select id, name, json from persona order by name, id").all() as Row[]).map(personaRow),
      listMarked: (): Persona[] => (q(personaListMarkedSql).all() as Row[]).map(markedPersonaRow),
      get: (id: string): Persona | undefined => {
        const r = q("select id, name, json from persona where id = ?").get(id) as Row | null
        return r ? personaRow(r) : undefined
      },
      put: (p: Persona) => putNamed("persona", p.id, p.name, JSON.stringify(p.text), p),
      putAndList: ({ default: mark, ...p }: Persona): Persona[] => {
        const steps: Step[] = []
        if (mark === undefined)
          steps.push(
            run(
              "insert or ignore into persona_default(id, persona) select 1, ? where not exists (select 1 from persona)",
              p.id,
            ),
          )
        steps.push(...putNamedSteps("persona", p.id, p.name, JSON.stringify(p.text), p))
        if (mark === true) steps.push(run("insert or replace into persona_default(id, persona) values(1, ?)", p.id))
        else if (mark === false) steps.push(run("delete from persona_default where id = 1 and persona = ?", p.id))
        const list = batch(db, [...steps, rows(personaListMarkedSql)]).at(-1)
        return objects(list).map(markedPersonaRow)
      },
      del: (id: string) => removeAsset("persona", id, personaDelRelated(id)),
      delAndList: (id: string): Persona[] => {
        const list = batch(db, [
          ...removeAssetSteps("persona", id, personaDelRelated(id)),
          rows(personaListMarkedSql),
        ]).at(-1)
        return objects(list).map(markedPersonaRow)
      },
      /** The persona marked the install's default, or none. */
      fallback: (): PersonaId | null => {
        const row = db.query<{ persona: string }, []>("select persona from persona_default where id = 1").get()
        return row ? PersonaId.make(row.persona, { disableChecks: true }) : null
      },
      /** Marked (`id`), or cleared (null). */
      mark: (id: string | null) => {
        if (id === null) q("delete from persona_default").run()
        else q("insert or replace into persona_default (id, persona) values (1, ?)").run(id)
      },
    },
    hats: {
      list: named<Hat>("hat", HatId).list,
      get: (id: string): Hat | undefined => {
        const r = q("select id, name, json from hat where id = ?").get(id) as Row | null
        return r ? hatRow(r) : undefined
      },
      put: (hat: Hat) => {
        const { id, name, ...body } = hat
        putNamed("hat", id, name, JSON.stringify(body), hat)
      },
      putAndList: (hat: Hat): Hat[] => {
        const { id, name, ...body } = hat
        const list = batch(db, [...putNamedSteps("hat", id, name, JSON.stringify(body), hat), rows(hatListSql)]).at(-1)
        return objects(list).map(hatRow)
      },
      del: (id: string) => removeAsset("hat", id),
    },
    packs: {
      edit: <T>(ids: string[], names: boolean, build: Parameters<typeof editPacks<T>>[3]) =>
        editPacks(db, ids, names, build),
      list: named<Layer>("pack", PackId).list,
      listMarked: (): (Layer & { default?: true })[] => (q(packListMarkedSql).all() as Row[]).map(markedPackRow),
      get: (id: string): Layer | undefined => {
        const r = q("select id,name,json from pack where id=?").get(id) as Row | null
        return r ? packRow(r) : undefined
      },
      put: (pack: Layer, mark?: unknown) => {
        const { id } = pack
        const steps = packSteps(pack)
        if (mark === true) steps.push(run("insert or replace into pack_default(id,pack) values(1,?)", id))
        if (mark === false) steps.push(run("delete from pack_default where pack=?", id))
        batch(db, steps)
      },
      putAndList: (pack: Layer, mark?: unknown): (Layer & { default?: true })[] => {
        const { id } = pack
        const steps = packSteps(pack)
        if (mark === true) steps.push(run("insert or replace into pack_default(id,pack) values(1,?)", id))
        if (mark === false) steps.push(run("delete from pack_default where pack=?", id))
        const list = batch(db, [...steps, rows(packListMarkedSql)]).at(-1)
        return objects(list).map(markedPackRow)
      },
      del: (id: string) => removeAsset("pack", id, packDelRelated(id)),
      delAndList: (id: string): (Layer & { default?: true })[] => {
        const list = batch(db, [...removeAssetSteps("pack", id, packDelRelated(id)), rows(packListMarkedSql)]).at(-1)
        return objects(list).map(markedPackRow)
      },
      /** The pack marked the install's default, or none. */
      default: (): PackId | null => {
        const row = db.query<{ pack: string }, []>("select pack from pack_default where id = 1").get()
        return row ? PackId.make(row.pack, { disableChecks: true }) : null
      },
      /** Marked (`id`), or cleared (null). */
      mark: (id: string | null) => {
        if (id === null) q("delete from pack_default").run()
        else q("insert or replace into pack_default (id, pack) values (1, ?)").run(id)
      },
    },
    secrets: named<Secret>("secret", SecretId),
    providers: named<Provider>("provider", ProviderId),
    /** Which (provider, model) runs each stage, one row; what it holds is decoded by the caller. */
    routing: {
      read: (): unknown => parse<unknown>(q("select json from routing where id = 1").get() as Row | null),
      write: (r: unknown) => void q("insert or replace into routing (id, json) values (1, ?)").run(JSON.stringify(r)),
    },
    network: {
      read: () => parse<string | false | null>(q("select json from network where id = 1").get() as Row | null) ?? null,
      write: (proxy: string | false | null) =>
        void q("insert or replace into network (id, json) values (1, ?)").run(JSON.stringify(proxy)),
    },
    /** The decision model's connection, one row; what it holds is decoded by the caller. */
    decision: {
      read: (): unknown => parse<unknown>(q("select json from decision where id = 1").get() as Row | null),
      write: (c: unknown) => void q("insert or replace into decision (id, json) values (1, ?)").run(JSON.stringify(c)),
    },
    /** The model-name table (names.ts) as last fetched, one row, with the ETag it came with. */
    names: {
      read: () => {
        const r = q("select etag, json from names where id = 1").get() as Row | null
        return r ? { etag: r["etag"] as string | null, names: parse<Names>(r)! } : undefined
      },
      write: (t: { etag: string | null; names: Names }) =>
        void q("insert or replace into names (id, etag, json) values (1, ?, ?)").run(t.etag, JSON.stringify(t.names)),
    },
    cards: {
      snapshot: (id: string) =>
        db.query<{ json: string; origin: string | null }, [string]>("select json, origin from card where id=?").get(id),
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
      /** A card written whole, with its facets (session.ts `facets`, the caller's reading) and its origin as projections
       *  beside the json, so the shelf's rows never decode a card. Answers what it stored (`CardWritten`). */
      put: (card: Card, projected: Facets, origin: Origin, anchor = true, preJson?: string): CardWritten => {
        const json =
          preJson ??
          (() => {
            const { id: _id, ...body } = card
            return JSON.stringify(body)
          })()
        const write = cardWrite(card, json, projected, origin)
        if (!anchor) {
          q(write.sql).run(...write.params!)
          return cardWritten(card, json, projected, origin)
        }
        const steps = [write]
        if (origin.via !== "builtin") {
          const obj = checkpointObject(checkpointValue("card", card))
          const prev = q("select hash from checkpoint where kind='card' and entity_id=?").get(card.id) as {
            hash: string
          } | null
          steps.push(...anchorSteps("card", card.id, obj, !!origin.edited))
          if (prev && prev.hash !== obj.hash) steps.push(...gcHashesSteps([prev.hash]))
        }
        batch(db, steps)
        return cardWritten(card, json, projected, origin)
      },
      /** Same write as `put`, returning the updated shelf list in the same batch (one bridge crossing). */
      putWithList: (
        card: Card,
        projected: Facets,
        origin: Origin,
        anchor = true,
        gc = true,
        preJson?: string,
      ): { written: CardWritten; cards: CardRow[] } => {
        const json =
          preJson ??
          (() => {
            const { id: _id, ...body } = card
            return JSON.stringify(body)
          })()
        const steps: Step[] = [cardWrite(card, json, projected, origin)]
        if (anchor && origin.via !== "builtin") {
          steps.push(...anchorSteps("card", card.id, checkpointObject(checkpointValue("card", card)), !!origin.edited))
          if (gc) steps.push(...gcSteps())
        }
        const list = batch(db, [...steps, rows(cardListSql)]).at(-1)
        return { written: cardWritten(card, json, projected, origin), cards: objects(list).map(cardRow) }
      },
      /** One card's json column, parsed (decoded by the caller); none when the table has no such id. */
      get: (id: string): unknown => parse<unknown>(q("select json from card where id = ?").get(id) as Row | null),
      /** The card, its stories (with their nodes and calls via cascade), and the player's local row on it. */
      del: (id: string) => removeAsset("card", id, cardDelRelated(id)),
      delWithList: (id: string): CardRow[] => {
        const list = batch(db, [...removeAssetSteps("card", id, cardDelRelated(id)), rows(cardListSql)]).at(-1)
        return objects(list).map(cardRow)
      },
    },
    depots: named<DepotRow>("depot", DepotId),
    /** Stories, a card's or every card's, newest first, each with its title (the player's, or none), its star, its turns and the
     *  last of them. The turns are on the head's line (head, its parent, up to the root): the nodes with a player
     *  input, a line or a note to the narrator (a note-only turn has `text: ""`). So a greeting is not a turn, a
     *  story with only its opening has none, and a swipe (a sibling carrying the same input) is still the one turn.
     *  The last turn is the line's input node with the greatest id (a child's id is greater than its parent's), and
     *  `last` is its input: what the manager previews, since every story of a card opens on the same greeting. Every
     *  line is walked once, each node read by its key and only its input extracted. */
    stories: {
      new: newStory.bind(null, db),
      useCardPack: useCardPack.bind(null, db),
      /** The row's own columns that a request needs (identity, card, persona) and what names its turns (its title and
       *  its card's): never a walk of the story's line. */
      get: (id: StoryId): StoryHead | undefined => {
        const r = q(STORY_ROW).get(id) as Row | null
        return r ? storyHead(r) : undefined
      },
      /** The card's rows (every card's when `card` is absent), or the one of them `only` names (none when that is
       *  another card's or no story): the walk starts from that story's head alone, so one row costs one line. */
      list: (card?: string, only?: StoryId): StoryRow[] => {
        const result =
          only !== undefined
            ? card !== undefined
              ? q(STORY_LIST_BY_CARD_AND_ID).all(only, card)
              : q(STORY_LIST_BY_ID).all(only)
            : card !== undefined
              ? q(STORY_LIST_BY_CARD).all(card)
              : q(STORY_LIST).all()
        return (result as Row[]).map(storyRow)
      },
      /** A name the player gave, or none; `updated` untouched, so a rename never reorders the list. */
      title: (id: StoryId, title: string | null) => void q("update story set title = ? where id = ?").run(title, id),
      /** Starred or not; `updated` untouched like a rename. The client puts the starred first. */
      star: (id: StoryId, starred: boolean) =>
        void q("update story set starred = ? where id = ?").run(starred ? 1 : 0, id),
      /** A new story, on `persona` from its first request (the card's default pick, copied: after this it is the story's own). */
      patch: patchStory.bind(null, db),
      create: (card: CardId, persona: PersonaId | null = null, yields = false, pack: PackId | null = null): StoryId =>
        StoryId.make(
          Number(
            q("insert into story (card, updated, persona, yields, pack) values (?, ?, ?, ?, ?)").run(
              card,
              Date.now(),
              persona,
              yields ? 1 : 0,
              pack,
            ).lastInsertRowid,
          ),
        ),
      del: (id: StoryId) => {
        q("delete from story where id = ?").run(id)
        gc()
      },
      /** Several at once, one transaction: the batch cleanup. Only the card's own go (any card's when it is absent);
       *  another card's, or no story, is skipped. The ids deleted are answered. */
      delMany: (card: string | undefined, ids: readonly StoryId[]): StoryId[] => {
        const [result] = batch(db, [
          rows(
            "delete from story where id in (select value from json_each(?1)) and (?2 is null or card=?2) returning id",
            JSON.stringify(ids),
            card ?? null,
          ),
          ...gcSteps(),
        ])
        return (result as { rows: number[][] }).rows.map(([id]) => StoryId.make(id))
      },
      /** The card's stories (every card's when it is absent) whose head's line holds `q` in a player's line, a note or the prose (the text parts of
       *  the reply), one Hit per story: the earliest hit node on the line (a snippet of the field that hit, the
       *  line first, then the note, then the prose), numbered by the turns up to it, and the count of hit nodes.
       *  ASCII case folds (`fold`, SQLite's lower()); a blank query hits nothing. The prose is gathered from the
       *  reply's parts in SQL (`json_each`), so no node's JSON is parsed here; the turn number is a running count
       *  over the line (a window), one pass. */
      search: (card: string | undefined, query: string): Hit[] => {
        const needle = fold(query.trim())
        if (!needle) return []
        const rows = q(
          `with recursive line(story, id, parent, text, note, invocations, prose) as (
             select s.id, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke')),
               (select group_concat(json_extract(p.value, '$.text'), '') from json_each(n.json, '$.reply') p
                  where json_extract(p.value, '$.type') = 'text')
               from story s join node n on n.story = s.id and n.id = s.head where (?1 is null or s.card = ?1)
             union all
             select l.story, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke')),
               (select group_concat(json_extract(p.value, '$.text'), '') from json_each(n.json, '$.reply') p
                  where json_extract(p.value, '$.type') = 'text')
               from node n join line l on n.story = l.story and n.id = l.parent),
           numbered as (
             select story, id, text, note, prose,
               count(*) filter (where text != '' or note is not null or invocations > 0) over (partition by story order by id) as turn
             from line)
           select story, id, text, note, prose, turn from numbered
           where instr(lower(text), ?2) > 0 or instr(lower(coalesce(note, '')), ?2) > 0 or instr(lower(coalesce(prose, '')), ?2) > 0
           order by story, id`,
        ).all(card ?? null, needle) as Row[]
        const hits = new Map<StoryId, Hit>()
        for (const r of rows) {
          const id = StoryId.make(Number(r["story"]))
          const seen = hits.get(id)
          if (seen) {
            seen.count++
            continue
          }
          const text = (r["text"] as string | null) ?? ""
          const note = (r["note"] as string | null) ?? ""
          const prose = (r["prose"] as string | null) ?? ""
          const [kind, field]: [Hit["kind"], string] = fold(text).includes(needle)
            ? ["input", text]
            : fold(note).includes(needle)
              ? ["note", note]
              : ["reply", prose]
          hits.set(id, { id, turn: r["turn"] as number, kind, text: snippet(field, needle), count: 1 })
        }
        return [...hits.values()]
      },
    },
    calls: (story: StoryId) => storyCalls(db, story),
    /** What a card's view stands on, in one batch (sqlite-view.ts): at a top-level read boundary, never inside a
     *  transaction. */
    viewRows: (ask: Parameters<typeof viewRows>[1]): ViewRows => viewRows(db, ask),
    /** log.ts's Store over one story: read the tree whole, write each Change as rows in one transaction, with the calls
     *  it files (session.ts `Filed`) in the same batch, after the node's row (sqlite-calls.ts `file`). The trace never
     *  costs the node: when the calls cannot be prepared or the batch that carries them fails, the change is written
     *  alone and `lost` hears why; a failure of the change itself is still thrown. */
    store: <T extends Noded>(story: StoryId, lost?: (cause: unknown) => void): Store<T, Filed> => ({
      read: (): Snapshot<T> => {
        const s = q("select head, next from story where id = ?").get(story) as Row | null
        if (!s) throw new InvalidRequest({ message: `no story ${story}` })
        const nodes = (q("select json from node where story = ? order by id").all(story) as Row[]).map((r) =>
          known(parse<T>(r)!),
        )
        return {
          nodes,
          head: s["head"] === null ? null : NodeId.make(Number(s["head"])),
          next: NodeId.make(Number(s["next"])),
        }
      },
      write: (c: Change<T>, log: Log<T>, filed?: Filed) => {
        const steps = (c.dropped ?? []).map((id) => run("delete from node where story=? and id=?", story, id))
        if (c.node)
          // REPLACE deletes the row and cascades to the trace that an amendment must keep.
          steps.push(
            run(
              `insert into node (story, id, parent, json) values (?, ?, ?, ?)
               on conflict (story, id) do update set parent=excluded.parent, json=excluded.json`,
              story,
              c.node.id,
              c.node.parent,
              JSON.stringify(c.node),
            ),
          )
        const { turns, lastInput } = storySummary(log)
        steps.push(
          run(
            "update story set head=?, next=?, updated=?, turns=?, last_input=? where id=?",
            log.head,
            log.next,
            Date.now(),
            turns,
            lastInput,
            story,
          ),
        )
        const droppedHashes = c.dropped?.length
          ? (
              q(
                "select distinct r.hash from call c join call_ref r on r.seq=c.seq where c.story=? and c.node in (select value from json_each(?))",
              ).all(story, JSON.stringify(c.dropped)) as { hash: string }[]
            ).map((r) => r.hash)
          : []
        const gc = gcHashesSteps(droppedHashes)
        let trace: Step[] = []
        if (filed?.calls.length)
          try {
            trace = storyCalls(db, story).file(filed.node, filed.calls)
          } catch (cause) {
            lost?.(cause)
          }
        if (!trace.length) return void batch(db, [...steps, ...gc])
        try {
          batch(db, [...steps, ...trace, ...gc])
        } catch (cause) {
          // the batch rolled back whole: the change alone next, and what that throws is the change's own failure
          batch(db, [...steps, ...gc])
          lost?.(cause)
        }
      },
    }),
    close: () => {
      if (closed) return
      closed = true
      db.close()
      onClose?.()
    },
  }
}
export type Data = ReturnType<typeof openSqlite>
