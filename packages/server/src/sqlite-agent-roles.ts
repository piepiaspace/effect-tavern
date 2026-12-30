// v48 (#380). Keep the stage and routing rules here as v47 knew them. Neither a future role's defaults nor
// the current card decoder decide which settings and revisions a player had when this step ran.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

type Pair = { provider: string; model: string }
type Stage = "narrate" | "record"
interface Routing {
  default?: Pair
  secondary?: Pair
  stages?: Partial<Record<Stage, Pair>>
  hat?: string
  secondaryHat?: string | null
  stageHats?: Partial<Record<Stage, string | null>>
}
const stagePair = (r: Routing, stage: Stage) =>
  r.stages?.[stage] ?? (stage === "record" ? r.secondary : undefined) ?? r.default

const stageHat = (r: Routing, stage: Stage) => {
  // A per-stage Hat was dormant while stages were off. An explicit null overrode even the main Hat: none, so no key.
  const own = r.stages && r.stageHats?.[stage]
  const worn = own === undefined && stage === "record" ? r.secondaryHat : own
  return (worn === undefined ? r.hat : worn) ?? undefined
}

const distinct = (pair: Pair | undefined, parent: Pair | undefined) =>
  pair?.provider === parent?.provider && pair?.model === parent?.model ? undefined : pair

/** `additions`: what every Agent chat with instructions of its own told the model, when they all told it the same. */
const roles = (r: Routing, additions: string | undefined) => {
  const narrator = stagePair(r, "narrate")
  const keeper = stagePair(r, "record")
  return {
    "builtin:narrator": { model: narrator, hat: stageHat(r, "narrate") },
    "builtin:worldkeeper": { model: distinct(keeper, narrator), hat: stageHat(r, "record") },
    // Free chats ran on the default whatever narrated. Sweep takes the title model and no Hat.
    "builtin:author": { model: distinct(r.default, narrator), userAdditions: additions },
    "builtin:sweep": { model: distinct(r.secondary ?? r.default, keeper) },
  }
}

const stages = ["lookup", "narrate", "polish", "record", "theater", "dream", "offstage"]
type Pipeline = Record<string, unknown>
type Knot = { pipeline?: Pipeline }
type Card = Knot & { storybook?: { knots: Knot[] } }

function switches<T extends Knot>(item: T): T {
  if (!item.pipeline) return item
  const { externalMcp, ...pipeline } = item.pipeline
  let changed = externalMcp !== undefined
  for (const key of stages) {
    if (pipeline[key] !== "direct" && pipeline[key] !== "agent") continue
    pipeline[key] = true
    changed = true
  }
  return changed ? { ...item, pipeline } : item
}

function migrateCard(card: Card): Card {
  const next = switches(card)
  const book = card.storybook
  if (!book) return next
  const knots = book.knots.map(switches)
  return knots.some((k, i) => k !== book.knots[i]) ? { ...next, storybook: { ...book, knots } } : next
}

// Patch only declared modes. Original booleans stay booleans. Reassert JSON at the subquery boundary on both hosts.
const policy = (source: string) => `json_patch(json_remove(${source}, '$.externalMcp'), (
  select json_group_object(key, json('true')) from json_each(${source})
  where key in ('${stages.join("','")}') and value in ('direct','agent')
))`

// A companion's settings and receipts belong to its definition. Cover every card write (including CAS edits,
// reinstalls and restores) in that write's transaction, without another synchronous bridge request.
const forget = (removed: string) => `
  delete from agent_role where card=old.id and role in (${removed});
  delete from mutation_receipt where target_kind='agent' and target_id in (
    select 'card:' || old.id || ':' || role from (${removed})
  );`

// An anchor sorts object keys. When the texts differ, compare the two trees by path (including array index),
// type and scalar value. Every path in a stored definition is unique and must occur on both sides.
const changedCompanions = `
  select a.value->>'id' as role from json_each(old.json,'$.agents') a
  where not exists (
    select 1 from json_each(new.json,'$.agents') b
    where b.value->>'id'=a.value->>'id' and (b.value=a.value or not exists (
      select 1 from (
        select fullkey,type,atom from json_tree(a.value)
        union all select fullkey,type,atom from json_tree(b.value)
      ) group by fullkey,type,atom having count(*)<>2
    ))
  )`

const BUDGET_SQL = `create table budget(id integer primary key check(id=1), json text not null);
create trigger agent_receipt_removed after delete on mutation_receipt when old.target_kind='agent' begin
  delete from blob where hash in (old.before_hash,old.after_hash) and ${unreachableV47};
end;`
/** v52: a role's settings under its id alone. */
export const AGENT_ROLE_SQL = "create table agent_role(role text primary key, json text not null);"
export const AGENT_ROLES_SQL = `${AGENT_ROLE_SQL}
${BUDGET_SQL}`

/** What v48 to v51 kept roles in, from when a card had companions. */
const CARD_ROLES_SQL = `
create table agent_role(card text not null default '', role text not null, json text not null, primary key(card,role));
create trigger card_agents_changed after update of json on card
when json_extract(old.json,'$.agents') is not json_extract(new.json,'$.agents') begin
  ${forget(changedCompanions)}
end;
create trigger card_agents_removed after delete on card begin
  ${forget("select value->>'id' as role from json_each(old.json,'$.agents')")}
end;`

// An Agent chat keeps its model and window. Its instructions are read before the last statements take them off
// (`additions`). Its automatic writes go with nothing in their place: no chat's own switch raises the one role.
const chatSettings = `
  update story set chat=case when chat->>'mode'='agent'
    then json_remove(chat,'$.externalMcp','$.autoApply','$.agentPrompt','$.effort','$.sampling','$.hat','$.pack','$.systemPrompt')
    else json_remove(chat,'$.externalMcp','$.autoApply','$.agentPrompt') end
  where chat is not null;`

interface Source {
  kind: "routing" | "instructions" | "card" | "blob"
  key: string
  body: string
}

const move = (table: string, column: string, filter = "1") =>
  `update ${table} set ${column}=m.hash from moved m
   where m.kind='blob' and m.was=${table}.${column} and ${filter};`

const has = (column: string, keys: readonly string[]) =>
  `(${keys.map((key) => `instr(${column},'"${key}"')`).join(" or ")})`

/** Every body a card is kept in that has one of `keys` somewhere: its row (`card`, under its id), and each revision an
 *  anchor, a draft or a receipt holds (`blob`, under its hash). */
export const cardBodies = (...keys: string[]) => `
    select 'card' as kind, id as key, json as body from card where ${has("json", keys)}
    union all select 'blob', hash, body from blob where hash in (
      select hash from anchor where kind='card'
      union select base_hash from card_draft union select head_hash from card_draft
      union select hash from card_draft_step
      union select before_hash from mutation_receipt where target_kind='card'
      union select after_hash from mutation_receipt where target_kind='card'
    ) and ${has("body", keys)}`

/** Each body rewritten in the temp table `moved` (kind, was, body, hash) in the place of the one it was, every reference
 *  to a revision with it. The old revisions are the caller's to collect. */
export const MOVE_CARDS = `
    update card set json=m.body, bytes=length(cast(m.body as blob)) from moved m where m.kind='card' and m.was=card.id;
    insert or ignore into blob(hash,encoding,body,byte_len,created_at)
      select m.hash,b.encoding,m.body,length(cast(m.body as blob)),b.created_at
      from moved m join blob b on b.hash=m.was where m.kind='blob';
    ${move("anchor", "hash", "anchor.kind='card'")}
    ${move("card_draft", "base_hash")}
    ${move("card_draft", "head_hash")}
    ${move("card_draft_step", "hash")}
    ${move("mutation_receipt", "before_hash", "target_kind='card'")}
    ${move("mutation_receipt", "after_hash", "target_kind='card'")}`

/** Six bridge requests including the upgrade transaction: setup, one read, one bulk insert, then all references
 *  move after their new bodies exist. A card blob may also be held as plain text or by a non-card receipt. */
export function migrateAgentRoles(db: Database) {
  db.exec(`${CARD_ROLES_SQL}
    ${BUDGET_SQL}
    insert into budget select 1, json_extract(json,'$.budget') from routing where json_type(json,'$.budget')='object';
    update story set policy=nullif(${policy("story.policy")},'{}') where policy is not null;
    update node set json=json_set(json,'$.commandStages',json(${policy("json_extract(node.json,'$.commandStages')")}))
      where json_type(json,'$.commandStages')='object';
    create temp table retired as select before_hash as hash from mutation_receipt where target_kind='routing'
      union select after_hash from mutation_receipt where target_kind='routing';
    delete from mutation_receipt where target_kind='routing';
    create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));`)

  const sources = db
    .query<Source, []>(`
    select 'routing' as kind, '' as key, json as body from routing
    union all select distinct 'instructions', '', chat->>'agentPrompt' from story
      where chat->>'mode'='agent' and chat->>'agentPrompt' is not null
    union all ${cardBodies("pipeline")}`)
    .all()
  const moved: { kind: string; was: string; body: string; hash?: string }[] = []
  const routing = sources.find((s) => s.kind === "routing")
  const told = sources.filter((s) => s.kind === "instructions")
  const additions = told.length === 1 ? told[0].body : undefined
  for (const [was, delta] of Object.entries(roles(routing ? JSON.parse(routing.body) : {}, additions))) {
    const json = JSON.stringify(delta)
    if (json !== "{}") moved.push({ kind: "role", was, body: json })
  }
  for (const { kind, key, body } of sources) {
    if (kind !== "card" && kind !== "blob") continue
    const value = JSON.parse(body) as Card
    const next = migrateCard(value)
    if (next === value) continue
    if (kind === "card") moved.push({ kind, was: key, body: JSON.stringify(next) })
    else moved.push({ kind, was: key, ...checkpointObject(next) })
  }
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))

  db.exec(`insert into agent_role(role,json) select was,body from moved where kind='role';
    ${chatSettings}
    ${MOVE_CARDS}
    delete from blob where hash in (select hash from retired union select was from moved where kind='blob')
      and ${unreachableV47};
    drop table moved;
    drop table retired;
    drop table routing;`)
}
