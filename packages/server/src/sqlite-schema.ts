// The library's schema and its version walk. A fresh or unversioned file is brought to the baseline at once (`rebase`):
// the tables as `schema` creates them, the columns added since (`migrations`), the story table rebuilt with
// `autoincrement`, the old rank rows folded (sqlite-overlay.ts) and the oldest nodes upgraded. Then each step of `steps`
// runs in its own transaction up to `latest` (`upgrade`); a schema change is a new step, never an edit of `schema`
// (a stamped library skips it).
import { Database } from "bun:sqlite"
import { migrateCheckpoints, upgradeCheckpointDates } from "./sqlite-checkpoints.ts"
import { migrateStripMemoryResources } from "./sqlite-context.ts"
import { migrateCausalNodes } from "./sqlite-causal-nodes.ts"
import { migrateCutDirector } from "./sqlite-cut-director.ts"
import { migrateStructuredPersona, migrateUnifiedEntries } from "./sqlite-entries.ts"
import { MEDIA_TABLES_SQL } from "./sqlite-media.ts"
import { NAMES_TABLE_SQL } from "./sqlite-names.ts"
import { NOTE_REF_SQL } from "./sqlite-notes.ts"
import { defaultPack, foldRanks } from "./sqlite-overlay.ts"
import {
  migrateExclusivePalette,
  migratePackSelection,
  migratePolishTags,
  migrateStarterTags,
} from "./sqlite-pack-selection.ts"
import { migrateNodeSearch, migrateToldSearch } from "./sqlite-search.ts"
import { migrateStateTree, migrateStateTreeRemnants } from "./sqlite-state-tree.ts"
import { migrateRecentWindow, migrateStoryPolicy, migrateWindowBudget } from "./sqlite-story-policy.ts"
import { THEME_TABLES_SQL } from "./sqlite-themes.ts"
import { migrateLocalAssembly } from "./sqlite-writing.ts"
import { parse, type Row } from "./sqlite-queries.ts"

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
// One baseline for all previously unversioned libraries, not a reconstruction of historical releases.
const baseline = 1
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
  migrateNodeSearch,
  migratePolishTags,
  THEME_TABLES_SQL,
  migrateStateTree,
  migrateStripMemoryResources,
  migrateStateTreeRemnants,
  // provider.cacheTtl ("5m" | "1h") -> provider.cache ("5m" | "1h" | "off") (#334)
  "update provider set json = json_remove(json_set(json, '$.cache', json_extract(json, '$.cacheTtl')), '$.cacheTtl') where json_type(json, '$.cacheTtl') is not null",
  NOTE_REF_SQL,
  migrateCutDirector,
  // a story's own dreaming switch (#343), become its stage policy (`migrateStoryPolicy`, below)
  "alter table story add column dreaming integer",
  // a card's bundle files (#265): stored objects, and the paths the card and its anchor map onto them (sqlite-media.ts)
  MEDIA_TABLES_SQL,
  NAMES_TABLE_SQL, // dated, so the newer of the row and the vendored baseline is the one in force
  // #348, one step: a node's facts by source, its told lines searched beside its text (sqlite-search.ts), the stage
  // policy as the only switch (the dreaming switches go), and the window's budget as the player's ceiling in tokens (the
  // fold threshold goes)
  (db) => [migrateCausalNodes, migrateToldSearch, migrateStoryPolicy, migrateWindowBudget].forEach((step) => step(db)),
  // #350: the install's ceiling is the recent transcript's and the only one (a story's own goes); the handoff goes off
  // every node, the calls it made kept as filed
  migrateRecentWindow,
]
export const latest = baseline + steps.length
export const upgrade = (db: Database, version: number) => {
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
    foldRanks(db)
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
