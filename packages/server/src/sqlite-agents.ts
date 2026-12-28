// A role's identity lives in the built-in definitions or on a card. Only the player's nonempty delta takes a row.
// A catalog write must still hold both the delta and the companion definition it read when its batch lands.
import { BUILTIN_AGENTS } from "@effect-tavern/runtime/src/agents/builtin.ts"
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/definition.ts"
import type { WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import type { Database } from "bun:sqlite"
import { InvalidRequest, Refused } from "./errors.ts"
import { batch, readBatch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { parse, type Row } from "./sqlite-queries.ts"
import { objects } from "./sqlite-view.ts"

const builtins = BUILTIN_AGENTS.map((a) => a.id)
const keyOf = (id: string) => {
  if (builtins.includes(id)) return { card: "", role: id }
  // A companion's local id cannot contain a colon.
  const at = id.lastIndexOf(":")
  if (id.startsWith("card:") && at > 5 && at < id.length - 1) return { card: id.slice(5, at), role: id.slice(at + 1) }
  return undefined
}

const deltaSql = "select json from agent_role where card=?1 and role=?2"
const qualifiedId = "case when card='' then role else 'card:' || card || ':' || role end"
const definitionSql = `select a.value from card c, json_each(c.json,'$.agents') a
  where c.id=?1 and a.value->>'id'=?2`

export function agentTarget(db: Database, id: string, moved: string) {
  const key = keyOf(id)
  if (!key) return undefined
  const { card, role } = key
  const row = db
    .query<{ json: string | null; definition: string | null }, [string, string]>(
      `select (${deltaSql}) as json, ${card ? `(${definitionSql})` : "null"} as definition`,
    )
    .get(card, role)!
  if (card && row.definition === null) return undefined
  const held = requireRow(
    moved,
    `select 1 where (${deltaSql}) is ?3${card ? ` and (${definitionSql})=?4` : ""}`,
    card,
    role,
    row.json,
    ...(card ? [row.definition] : []),
  )
  return { state: { value: row.json === null ? {} : JSON.parse(row.json) }, held, row }
}

export const agentTargets = (db: Database) =>
  db
    .query<{ id: string; json: string | null }, [string]>(`
    with roles(card,role) as (
      select '', value from json_each(?)
      union all select c.id, a.value->>'id' from card c, json_each(c.json,'$.agents') a
    )
    select ${qualifiedId} as id, json
    from roles left join agent_role using(card,role)`)
    .all(JSON.stringify(builtins))
    .map(({ id, json }) => ({ id, value: json === null ? {} : JSON.parse(json) }))

export function agentStep(id: string, value: unknown) {
  const key = keyOf(id)
  if (!key) throw new InvalidRequest({ message: `Unknown agent ${id}` })
  const json = JSON.stringify(value)
  return json === "{}"
    ? run("delete from agent_role where card=? and role=?", key.card, key.role)
    : run("insert or replace into agent_role(card,role,json) values(?,?,?)", key.card, key.role, json)
}

// What goes from every role with the row it names, in the batch that takes or changes that row: two statements whatever
// the library holds. A role left with nothing set keeps no row.
const clearedRoles = (update: Step): Step[] => [update, run("delete from agent_role where json='{}'")]
/** A Hat gone, off the roles that wore it. */
export const unwornSteps = (hat: string) =>
  clearedRoles(run("update agent_role set json=json_remove(json,'$.hat') where json->>'$.hat'=?", hat))
/** The bindings to a provider's models it no longer lists; all of them once it is gone. */
export const unboundSteps = (provider: string, listed: readonly string[] = []) =>
  clearedRoles(
    run(
      `update agent_role set json=json_remove(json,'$.model') where json->>'$.model.provider'=?
        and json->>'$.model.model' not in (select value from json_each(?))`,
      provider,
      JSON.stringify(listed),
    ),
  )
/** Every tool granted of an MCP server, taken back. */
export const revokedSteps = (server: string) =>
  clearedRoles(
    run(
      `with kept(card,role,list) as (
        select card, role, (select json_group_array(json(value)) from json_each(a.json,'$.externalMcp') where value->>'serverId'<>?1)
        from agent_role a
        where exists (select 1 from json_each(a.json,'$.externalMcp') where value->>'serverId'=?1)
      )
      update agent_role set json=case when list='[]' then json_remove(json,'$.externalMcp')
        else json_set(json,'$.externalMcp',json(list)) end
      from kept where kept.card=agent_role.card and kept.role=agent_role.role`,
      server,
    ),
  )

const changed = (name: string) =>
  new Refused({ code: "asset-changed", message: `${name} has changed since it was read`, status: 409 })

const budgetSql = "select json from budget where id=1"
export const agentStores = (db: Database, bump: () => void, version: () => number) => {
  const row = () => db.query<{ json: string }, []>(budgetSql).get()
  // A cold session needs the role deltas and budget in one /__db crossing. Keep the budget only while the
  // configuration stands. A revision check always reads the actual row immediately before its write.
  let prefetched: { version: number; budget: Row | null } | undefined
  const agents = {
    read: (id: string): AgentDelta => {
      const key = keyOf(id)
      if (!key) return {}
      return parse<AgentDelta>(db.query<{ json: string }, [string, string]>(deltaSql).get(key.card, key.role)) ?? {}
    },
    list: (): Record<string, AgentDelta> => {
      const current = version()
      const [roles, budgets] = readBatch(db, [
        rows(`select ${qualifiedId} as id,json from agent_role`),
        rows(budgetSql),
      ]).map(objects)
      prefetched = { version: current, budget: budgets[0] ?? null }
      return Object.fromEntries(roles.map(({ id, json }) => [id as string, JSON.parse(json as string)]))
    },
    companions: (): { card: string; agents: unknown }[] =>
      db
        .query<{ card: string; agents: string }, []>(`
      select id as card, json_extract(json,'$.agents') as agents from card
      where json_type(json,'$.agents') is not null order by id`)
        .all()
        .map(({ card, agents }) => ({ card, agents: JSON.parse(agents) })),
    write: (id: string, delta: AgentDelta, rev?: string) => {
      const steps: Step[] = []
      if (rev !== undefined) {
        const stored = agentTarget(db, id, "asset-changed")
        if (!stored || revisionHash(stored.state.value) !== rev) throw changed(`agent ${id}`)
        steps.push(stored.held)
      } else {
        const key = keyOf(id)
        if (key?.card) steps.push(requireRow(`Unknown agent ${id}`, definitionSql, key.card, key.role))
      }
      batch(db, [...steps, agentStep(id, delta)])
      bump()
    },
  }
  const budget = {
    read: () => parse<WindowSetting>(prefetched?.version === version() ? prefetched.budget : row()),
    write: (budget: WindowSetting | undefined, rev?: string) => {
      const steps: Step[] = []
      if (rev !== undefined) {
        const before = row()
        if (revisionHash(parse<WindowSetting>(before) ?? {}) !== rev) throw changed("budget")
        steps.push(requireRow("asset-changed", `select 1 where (${budgetSql}) is ?`, before?.json ?? null))
      }
      steps.push(
        budget === undefined
          ? run("delete from budget where id=1")
          : run("insert or replace into budget(id,json) values(1,?)", JSON.stringify(budget)),
      )
      batch(db, steps)
      bump()
    },
  }
  return { agents, budget }
}
