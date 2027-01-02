// The library's schema and version walk. A fresh file (`user_version = 0`) is initialized directly to the current
// `latest` schema in one transaction (`initialize`), including the seeded starter writing pack and its initial
// checkpoint. Libraries from v0.35.0 (`user_version = 32`) upgrade cleanly through `steps` up to `latest`; a schema
// change edits `schema` to the new shape and appends the step that brings a stamped library there (a stamped library
// skips `initialize`).
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { AGENT_ROLES_SQL, migrateAgentRoles } from "./sqlite-agent-roles.ts"
import { migrateAgentWorks } from "./sqlite-agent-works.ts"
import { migrateAttachments } from "./sqlite-attachments.ts"
import { migrateCardPreferences } from "./sqlite-card-preferences.ts"
import { migrateCausalNodes } from "./sqlite-causal-nodes.ts"
import { CHECKPOINT_TABLES_SQL, initialPackAnchor } from "./sqlite-checkpoints.ts"
import { EXTERNAL_MCP_SQL, MEDIA_TABLES_SQL } from "./sqlite-media.ts"
import { NAMES_TABLE_SQL } from "./sqlite-names.ts"
import { OUTSIDE_TABLE_SQL, migrateConversations, STORY_INDEXES_SQL, storyTableSql } from "./sqlite-conversations.ts"
import { migratePassageBoundary } from "./sqlite-passage-boundary.ts"
import { ATTACHMENT_REF_SQL, NOTE_REF_SQL, TOOL_REF_SQL } from "./sqlite-refs.ts"
import { migrateToldSearch, SEARCH_TABLES_SQL } from "./sqlite-search.ts"
import { migrateRecentWindow, migrateStoryPolicy, migrateWindowBudget } from "./sqlite-story-policy.ts"
import { migrateTheaterPhase } from "./sqlite-theater-phase.ts"
import { APPEARANCE_TABLE_SQL, migrateAppearance } from "./sqlite-themes.ts"
import { VERSION_SQL, migrateVersions } from "./sqlite-versions.ts"
import { RECEIPT_SQL, WRITES_SQL } from "./sqlite-writes.ts"

const AGENT_CHECKPOINT_SQL = `
create table if not exists agent_checkpoint (
  story integer not null,
  node integer not null,
  run_id text not null,
  generation integer not null check (generation >= 0),
  json text not null,
  primary key (story, node),
  unique (story, run_id),
  foreign key (story, node) references node (story, id) on delete cascade
);
create index if not exists agent_checkpoint_run on agent_checkpoint(story, run_id, generation);
`

const schema = `
create table if not exists persona (id text primary key, name text not null, json text not null);
create table if not exists persona_default (id integer primary key check (id = 1), persona text not null);
create table if not exists hat (id text primary key, name text not null, json text not null);
create table if not exists pack (id text primary key, name text not null, json text not null);
create table if not exists pack_default (id integer primary key check (id = 1), pack text not null);
create table if not exists local (card text primary key, json text not null);
create table if not exists secret (id text primary key, name text not null, json text not null);
create table if not exists provider (id text primary key, name text not null, json text not null);
create table if not exists network (id integer primary key check (id = 1), json text not null);
create table if not exists decision_provider (id text primary key, name text not null, json text not null);
create table if not exists decision_active (id integer primary key check (id = 1), provider text not null, model text not null);
${OUTSIDE_TABLE_SQL};
create table if not exists depot (id text primary key, name text not null, json text not null);
create table if not exists card (id text primary key, title text not null, json text not null, updated integer not null, summary text, facets text, origin text, bytes integer not null default 0, world text not null default '[]');
${storyTableSql("story")};
${STORY_INDEXES_SQL};
create table if not exists node (story integer not null references story (id) on delete cascade, id integer not null,
  parent integer, json text not null, primary key (story, id));
${AGENT_CHECKPOINT_SQL}
create table if not exists call (seq integer primary key autoincrement, story integer not null, node integer not null,
  json text not null, foreign key (story, node) references node (story, id) on delete cascade);
create index if not exists call_node on call (story, node);
create index if not exists call_story_seq on call (story, seq desc);
${CHECKPOINT_TABLES_SQL}
${NOTE_REF_SQL};
${TOOL_REF_SQL};
${ATTACHMENT_REF_SQL};
${RECEIPT_SQL}
${VERSION_SQL}
${AGENT_ROLES_SQL}
${SEARCH_TABLES_SQL}
${APPEARANCE_TABLE_SQL};
${MEDIA_TABLES_SQL}
${EXTERNAL_MCP_SQL}
${NAMES_TABLE_SQL};
`

// v0.35.0 shipped at user_version 32; keep only the upgrade steps from v32 for smooth in-app updates to 1.x.
export const baseline = 32
/** One upgrade step. `rebuilds`: it drops and recreates a table other tables reference (SQLite's twelve-step schema
 *  change), so foreign keys go off around it: off before its transaction opens (inside one the pragma is a silent
 *  no-op, and the drop would cascade through every child row), checked whole before it commits, on again after it
 *  either way. Only such a step runs without them. */
interface UpgradeStep {
  readonly run: (db: Database) => void
  readonly rebuilds?: true
}
/** v53's reading of the old decision row's model. SQLite's own `trim` takes spaces alone. */
const DECISION_MODEL = `trim(coalesce(json_extract(json, '$.model'), ''), char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))`

// Step i upgrades a library from `baseline + i` to `baseline + i + 1` in one transaction.
const steps: readonly UpgradeStep[] = [
  // v32 -> v33 (#348): causal node facts, told search, stage policy, and token window budget
  {
    run: (db) =>
      [migrateCausalNodes, migrateToldSearch, migrateStoryPolicy, migrateWindowBudget].forEach((step) => step(db)),
  },
  // v33 -> v34 (#350): install-wide recent transcript ceiling, drop story.budget and node.handoff
  { run: migrateRecentWindow },
  // v34 -> v35 (#352): conversations by kind, the built-in free-chat card's stories become free chats, tool_ref
  { run: migrateConversations, rebuilds: true },
  // Early v35 libraries already had conversations but predated receipts, drafts and outside permissions.
  { run: (db) => db.exec(`${WRITES_SQL}; ${OUTSIDE_TABLE_SQL};`) },
  // v36 -> v37: move tool chats (including bound incidents) to Agent. Preserve unattended writes only
  // where the player already enabled both the settings group and admin access. Frozen turns stay intact.
  {
    run: (db) =>
      db.exec(`
      update story set chat = json_patch(
        json_remove(chat, '$.scope', '$.enabledToolGroups', '$.externalMcpIds'),
        case when chat_grant is not null or json_array_length(chat, '$.enabledToolGroups') > 0 then
          json_object('mode', 'agent', 'systemPrompt', null, 'agentPrompt', json_extract(chat, '$.systemPrompt'),
            'autoApply', case when json_extract(chat, '$.scope') = 'admin' and exists (
              select 1 from json_each(story.chat, '$.enabledToolGroups') where value = 'settings'
            ) then json('true') end)
        else '{}' end)
      where kind = 'chat'`),
  },
  // v37 -> v38 (#353): freeze executable stages as modes. A policy's false still disables a stage.
  // `json()` around the subquery: whether its value still counts as JSON is up to the SQLite build, else it is a string.
  {
    run: (db) =>
      db.exec(`
      update node set json = json_patch(json, json_object('frozenPlan', json((
        select json_group_object(key, case type when 'true' then 'direct' else 'off' end)
        from json_each(node.json, '$.frozenPlan')
        where key in ('lookup','narrate','polish','record','theater','dream') and type in ('true','false')
      )))) where json_type(json, '$.frozenPlan') = 'object';
      update story set policy = json_patch(policy, (
        select json_group_object(key, 'direct') from json_each(story.policy)
        where key in ('lookup','narrate','polish','record','theater','dream') and type = 'true'
      )) where policy is not null;`),
  },
  // v38 -> v39: some SQLite builds stored the modes as a string, losing offstage.
  // Only an enabled dream proves offstage was open.
  {
    run: (db) =>
      db.exec(`
      update node set json = json_set(json, '$.frozenPlan',
        json_set(json_extract(json, '$.frozenPlan'), '$.offstage',
          json(case json_extract(json_extract(json, '$.frozenPlan'), '$.dream') when 'direct' then 'true' else 'false' end)))
      where json_type(json, '$.frozenPlan') = 'text';`),
  },
  // v39 -> v40: index call(story, seq desc) for trace eviction, materialize card.bytes & card.world so cards.index
  // never reads card.json, and materialize story.first_input so CHAT_LIST avoids a correlated subquery per row.
  {
    run: (db) => {
      const cols = new Set(
        (
          db
            .query(
              "select 'card.' || name as col from pragma_table_info('card') union all select 'story.' || name from pragma_table_info('story')",
            )
            .all() as { col: string }[]
        ).map((r) => r.col),
      )
      const ddl: string[] = []
      if (!cols.has("card.bytes")) ddl.push("alter table card add column bytes integer not null default 0")
      if (!cols.has("card.world")) ddl.push("alter table card add column world text not null default '[]'")
      if (!cols.has("story.first_input")) ddl.push("alter table story add column first_input text")
      db.exec(`
      ${ddl.length ? `${ddl.join(";\n")};` : ""}
      create index if not exists call_story_seq on call (story, seq desc);
      update card set
        bytes = length(cast(json as blob)),
        world = coalesce((
          select json_group_array(value)
          from json_each('["state","logic","storybook"]')
          where json_type(card.json, '$.' || value) is not null
        ), '[]');
      update story set first_input = (
        select json_extract(n.json, '$.input')
        from node n join node_text x on x.story = n.story and x.node = n.id
        where n.story = story.id and x.is_turn = 1
        order by n.id limit 1
      ) where kind = 'chat';`)
    },
  },
  // v40 -> v41: the reply is the narrator's again, polish's take beside it. Polish had left the reply one text part, its
  // own, with the narrator's prose in rawProse. The prose a turn reads as is the same, so its search text stands.
  {
    run: (db) =>
      db.exec(`
      update node set json = json_remove(json_set(json,
        '$.polished', json_object('text', (
          select json_extract(value, '$.text') from json_each(node.json, '$.reply')
          where json_extract(value, '$.type') = 'text'
        ), 'shown', json('true')),
        '$.reply', json((
          select json_group_array(json(case json_extract(value, '$.type')
            when 'text' then json_set(value, '$.text', json_extract(node.json, '$.rawProse')) else value end))
          from json_each(node.json, '$.reply')
        ))), '$.rawProse')
      where json_type(json, '$.rawProse') = 'text';`),
  },
  // v41 -> v42: only dedicated decision services supply probabilities.
  {
    run: (db) =>
      db.exec(`delete from decision where json_extract(json, '$.mode') = 'llm';
               update decision set json = json_remove(json, '$.mode');`),
  },
  // v42 -> v43: a card declares no player character, and keeps no writing pack for its new stories
  { run: migrateCardPreferences },
  // v43 -> v44 (#368): one revision hash, named anchors, drafts pinned to their base with private steps
  { run: migrateVersions },
  // v44 -> v45 (#371): external MCP servers, and the media that nodes and runs in flight hold
  { run: (db) => db.exec(EXTERNAL_MCP_SQL) },
  // v45 -> v46: an attachment's text leaves its node for the shared blobs
  { run: migrateAttachments },
  // v46 -> v47 (#379): a deliberately suspended AgentCore run keeps only its control checkpoint beside the chat node.
  { run: (db) => db.exec(AGENT_CHECKPOINT_SQL) },
  // v47 -> v48 (#380): role deltas and a standalone window budget, boolean stage policies on cards and stories.
  { run: migrateAgentRoles },
  // v48 -> v49 (#388): drop in-tavern role permissions, required pack overrides (workshop/external) and MCP server trust;
  // also normalize pre-9068f9fe object-form `$.hat` (`{kind:"none"}` / `{kind:"use",id}`) left on early v48 dev libraries.
  {
    run: (db) =>
      db.exec(`
      update agent_role set json = json_remove(json, '$.permission', '$.packs.workshop', '$.packs.external');
      update agent_role set json = case
        when json->>'$.hat.kind' = 'use' and json_type(json, '$.hat.id') = 'text'
          then json_set(json, '$.hat', json->>'$.hat.id')
        else json_remove(json, '$.hat')
      end
        where json_type(json, '$.hat') = 'object';
      update agent_role set json = json_remove(json, '$.packs')
        where json_type(json, '$.packs') = 'object'
          and not exists (select 1 from json_each(agent_role.json, '$.packs'));
      delete from agent_role where json = '{}';
      update external_mcp set json = json_remove(json, '$.trusted');`),
  },
  // v49 -> v50: one appearance row in place of saved themes
  { run: migrateAppearance },
  // v50 -> v51: a role's model, effort, Hat and instructions on each of its works; a companion follows no role
  { run: migrateAgentWorks },
  // v51 -> v52 (#391): the four roles that ship are all there are, so no card carries one and no theater names one; a
  // card's theater that reads the state says it is written after record, and a pack's reads none; story choices move
  // onto `story.choices`, dropping `story.yields`, `story.policy`, `local.names` and `local.persona`.
  { run: migrateTheaterPhase, rebuilds: true },
  // v52 -> v53: multi-provider decision services (`decision_provider` + `decision_active`), migrating any legacy
  // singleton `decision` row (`typesafe` -> `systemone`, preserving url/proxy/headers/enabled, the model trimmed as
  // JavaScript trims it, and the key unless the vault no longer has it).
  {
    run: (db) =>
      db.exec(`
      create table if not exists decision_provider (id text primary key, name text not null, json text not null);
      create table if not exists decision_active (id integer primary key check (id = 1), provider text not null, model text not null);
      insert into decision_provider (id, name, json)
      select
        'decision-default',
        case json_extract(json, '$.driver')
          when 'openrouter' then 'OpenRouter Decisions'
          when 'typesafe' then 'System One (Clef / Jev)'
          when 'systemone' then 'System One (Clef / Jev)'
          when 'openai' then 'OpenAI Decisions'
          else 'Google Gemini Decisions'
        end,
        json_set(
          json_remove(json, '$.driver', '$.model'),
          '$.format',
          case json_extract(json, '$.driver')
            when 'openrouter' then 'openrouter'
            when 'typesafe' then 'systemone'
            when 'systemone' then 'systemone'
            when 'openai' then 'openai'
            else 'google'
          end,
          '$.models',
          case when ${DECISION_MODEL} <> '' then json_array(${DECISION_MODEL}) else json('[]') end
        )
      from decision
      where id = 1 and json_valid(json) and json_type(json) = 'object';
      insert into decision_active (id, provider, model)
      select 1, 'decision-default', ${DECISION_MODEL}
      from decision
      where id = 1 and json_valid(json) and json_type(json) = 'object'
        and ${DECISION_MODEL} <> '';
      update decision_provider set json = json_remove(json, '$.secret')
      where json_extract(json, '$.secret') not in (select id from secret);
      drop table if exists decision;`),
  },
  // v53 -> v54: a passage's boundary is a `chapter` or a `reset`, on every node and card revision; what a player said
  // while a free chat's turn ran is found by search
  { run: migratePassageBoundary },
  // v54 -> v55: materialize active-branch depth (0 at root, increasing toward head, NULL off-branch) and turn numbers
  // on node_text with a partial covering index so workspace chat search avoids recursive CTE ancestor walks.
  {
    run: (db) => {
      const cols = new Set(
        (db.query("select name from pragma_table_info('node_text')").all() as { name: string }[]).map((r) => r.name),
      )
      const ddl: string[] = []
      if (!cols.has("active_depth")) ddl.push("alter table node_text add column active_depth integer")
      if (!cols.has("active_turn")) ddl.push("alter table node_text add column active_turn integer")
      db.exec(`
      ${ddl.length ? `${ddl.join(";\n")};` : ""}
      update node_text set active_depth = null, active_turn = null
        where active_depth is not null or active_turn is not null;
      with recursive
      line(story, id, parent, step, is_turn) as (
        select s.id, n.id, n.parent, 0, coalesce(nt.is_turn, 0)
        from story s
        join node n on n.story = s.id and n.id = s.head
        left join node_text nt on nt.story = n.story and nt.node = n.id
        where s.head is not null
        union all
        select l.story, n.id, n.parent, l.step + 1, coalesce(nt.is_turn, 0)
        from line l
        join node n on n.story = l.story and n.id = l.parent
        left join node_text nt on nt.story = n.story and nt.node = n.id
      ),
      depths as (
        select story, id,
          max(step) over (partition by story) - step as active_depth,
          sum(is_turn) over (partition by story order by step desc rows between unbounded preceding and current row) as active_turn
        from line
      )
      update node_text
      set active_depth = d.active_depth, active_turn = d.active_turn
      from depths d
      where node_text.story = d.story and node_text.node = d.id;
      create index if not exists node_text_active on node_text (story, active_depth desc, node) where active_depth is not null;`)
    },
  },
]

export const latest = baseline + steps.length

/** The schema the brief v1.0.0 release stamped `user_version = 1`: v34's. Pinned, never `latest`: such a library walks
 *  every step from here like any v34 one. */
export const V100_SCHEMA_VERSION = 34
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
    if (step.rebuilds) db.exec("pragma foreign_keys = off")
    try {
      db.exec("begin immediate")
      try {
        step.run(db)
        if (step.rebuilds) {
          const broken = db.query("pragma foreign_key_check").all()
          if (broken.length)
            throw new Error(
              `upgrade to ${v + 1} leaves ${broken.length} broken references: ${JSON.stringify(broken.slice(0, 3))}`,
            )
        }
        db.exec(`pragma user_version = ${v + 1}; commit`)
      } catch (e) {
        db.exec("rollback")
        throw e
      }
    } finally {
      if (step.rebuilds) db.exec("pragma foreign_keys = on")
    }
  }
}
