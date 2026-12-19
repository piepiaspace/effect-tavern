// The library's 1.0.0 schema and version walk. A fresh file (`user_version = 0`) is initialized directly to the
// current `latest` schema in one transaction (`initialize`), including the seeded starter writing pack and its initial
// checkpoint. Libraries from v0.35.0 (`user_version = 32`) upgrade cleanly through `steps` up to `latest`; any future
// schema change appends a new step to `steps`, never editing `schema` (a stamped library skips `initialize`).
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { migrateCausalNodes } from "./sqlite-causal-nodes.ts"
import { CHECKPOINT_TABLES_SQL, initialPackAnchor } from "./sqlite-checkpoints.ts"
import { MEDIA_TABLES_SQL } from "./sqlite-media.ts"
import { NAMES_TABLE_SQL } from "./sqlite-names.ts"
import { NOTE_REF_SQL } from "./sqlite-notes.ts"
import { migrateToldSearch, SEARCH_TABLES_SQL } from "./sqlite-search.ts"
import { migrateRecentWindow, migrateStoryPolicy, migrateWindowBudget } from "./sqlite-story-policy.ts"
import { THEME_TABLES_SQL } from "./sqlite-themes.ts"

const schema = `
create table if not exists persona (id text primary key, name text not null, json text not null);
create table if not exists persona_default (id integer primary key check (id = 1), persona text not null);
create table if not exists hat (id text primary key, name text not null, json text not null);
create table if not exists pack (id text primary key, name text not null, json text not null);
create table if not exists pack_default (id integer primary key check (id = 1), pack text not null);
create table if not exists local (card text primary key, json text not null);
create table if not exists secret (id text primary key, name text not null, json text not null);
create table if not exists provider (id text primary key, name text not null, json text not null);
create table if not exists routing (id integer primary key check (id = 1), json text not null);
create table if not exists network (id integer primary key check (id = 1), json text not null);
create table if not exists decision (id integer primary key check (id = 1), json text not null);
create table if not exists depot (id text primary key, name text not null, json text not null);
create table if not exists card (id text primary key, title text not null, json text not null, updated integer not null, summary text, facets text, origin text);
create table if not exists story (
  id integer primary key autoincrement,
  card text not null,
  title text,
  head integer,
  next integer not null default 0,
  updated integer not null,
  starred integer not null default 0,
  persona text,
  yields integer not null default 0,
  pack text,
  turns integer not null default 0,
  last_input text,
  policy text
);
create index if not exists story_card_updated on story(card, updated desc, id desc);
create index if not exists story_updated_id on story(updated desc, id desc);
create index if not exists story_persona on story(persona);
create index if not exists story_pack on story(pack);
create table if not exists node (story integer not null references story (id) on delete cascade, id integer not null,
  parent integer, json text not null, primary key (story, id));
create table if not exists call (seq integer primary key autoincrement, story integer not null, node integer not null,
  json text not null, foreign key (story, node) references node (story, id) on delete cascade);
create index if not exists call_node on call (story, node);
${CHECKPOINT_TABLES_SQL}
${NOTE_REF_SQL};
${SEARCH_TABLES_SQL}
${THEME_TABLES_SQL};
${MEDIA_TABLES_SQL}
${NAMES_TABLE_SQL};
`

// v0.35.0 shipped at user_version 32; keep only the v32 -> v34 upgrade steps for smooth in-app updates to 1.0.x.
export const baseline = 32
// Step i upgrades a library from `baseline + i` to `baseline + i + 1` in one transaction.
const steps: readonly (string | ((db: Database) => void))[] = [
  // v32 -> v33 (#348): causal node facts, told search, stage policy, and token window budget
  (db) => [migrateCausalNodes, migrateToldSearch, migrateStoryPolicy, migrateWindowBudget].forEach((step) => step(db)),
  // v33 -> v34 (#350): install-wide recent transcript ceiling, drop story.budget and node.handoff
  migrateRecentWindow,
]

export const latest = baseline + steps.length

/** Detect a fresh database stamped `user_version = 1` by the brief v1.0.0 release (already on the v34 schema). */
export const isFlattenedV100 = (db: Database): boolean =>
  (db.query("select name from pragma_table_info('story')").all() as { name: string }[]).some((c) => c.name === "policy")

const initialize = (db: Database) => {
  db.exec("begin immediate")
  try {
    db.exec(schema)
    const { id, name, ...rest } = createStarterPack()
    db.query("insert into pack (id, name, json) values (?, ?, ?)").run(id, name, JSON.stringify(rest))
    db.query("insert into pack_default (id, pack) values (1, ?)").run(id)
    const anchor = checkpointObject(checkpointValue("pack", { id, name, ...rest }))
    for (const step of initialPackAnchor(id, anchor)) db.query(step.sql).run(...(step.params ?? []))
    db.exec(`pragma user_version = ${latest}; commit`)
  } catch (e) {
    db.exec("rollback")
    throw e
  }
}

export const upgrade = (db: Database, version: number) => {
  if (version === latest) return
  if (version === 0) {
    initialize(db)
    return
  }
  if (version < baseline)
    throw new Error(
      `library version ${version} is from an unsupported pre-v0.35.0 release (minimum supported: ${baseline})`,
    )
  for (let v = version; v < latest; v++) {
    const step = steps[v - baseline]
    db.exec("begin immediate")
    try {
      if (typeof step === "string") db.exec(step)
      else step(db)
      db.exec(`pragma user_version = ${v + 1}; commit`)
    } catch (e) {
      db.exec("rollback")
      throw e
    }
  }
}
