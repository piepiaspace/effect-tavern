// A role's identity lives in the four definitions that ship, whatever cards are on the shelf. Only the player's nonempty
// delta takes a row, in its one stored shape (runtime agents/delta.ts): no work, map or row is there with nothing in it.
// A catalog write must still hold the delta it read when its batch lands.
import { BUILTIN_AGENTS } from "@effect-tavern/runtime/src/agents/builtin.ts"
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/definition.ts"
import type { WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import type { Database } from "bun:sqlite"
import { InvalidRequest, Refused } from "./errors.ts"
import { batch, readBatch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { parse, type Row } from "./sqlite-queries.ts"
import { objects } from "./sqlite-view.ts"

const roles = BUILTIN_AGENTS.map((a) => a.id)
const deltaSql = "select json from agent_role where role=?1"
const valueOf = (json: string | null) => normalizedAsset("agent", json === null ? {} : JSON.parse(json))

export function agentTarget(db: Database, id: string, moved: string) {
  if (!roles.includes(id)) return undefined
  const row = db.query<{ json: string | null }, [string]>(`select (${deltaSql}) as json`).get(id)!
  return {
    state: { value: valueOf(row.json) },
    held: requireRow(moved, `select 1 where (${deltaSql}) is ?2`, id, row.json),
    row,
  }
}

export const agentTargets = (db: Database) =>
  db
    .query<{ id: string; json: string | null }, [string]>(
      "select r.value as id, a.json from json_each(?) r left join agent_role a on a.role=r.value",
    )
    .all(JSON.stringify(roles))
    .map(({ id, json }) => ({ id, value: valueOf(json) }))

export function agentStep(id: string, value: unknown) {
  if (!roles.includes(id)) throw new InvalidRequest({ message: `Unknown agent ${id}` })
  const json = JSON.stringify(normalizedAsset("agent", value))
  return json === "{}"
    ? run("delete from agent_role where role=?", id)
    : run("insert or replace into agent_role(role,json) values(?,?)", id, json)
}

// What goes from every role with the row it names, in the batch that takes or changes that row: a fixed number of
// statements whatever the library holds. A role left with nothing set keeps no row.
const clearedRoles = (update: Step): Step[] => [update, run("delete from agent_role where json='{}'")]
/** `key` off every work `gone` is true of (an SQL condition on `value`, the work's settings), a work left with nothing
 *  gone from its role, and `works` with the last of them. */
const clearedWorks = (key: "hat" | "model", gone: string, ...params: string[]) =>
  clearedRoles(
    run(
      `with kept(role,works) as (
        select role, (
          select json_group_object(key, json(rest)) from (
            select key, case when ${gone} then json_remove(value,'$.${key}') else value end as rest
            from json_each(a.json,'$.works')
          ) where rest<>'{}'
        )
        from agent_role a where exists (select 1 from json_each(a.json,'$.works') where ${gone})
      )
      update agent_role set json=case when works='{}' then json_remove(json,'$.works')
        else json_set(json,'$.works',json(works)) end
      from kept where kept.role=agent_role.role`,
      ...params,
    ),
  )
/** A Hat gone, off the works and per-story narrator overrides that wore it. */
export const unwornSteps = (hat: string): Step[] => [
  ...clearedWorks("hat", "value->>'$.hat' is ?1", hat),
  run(
    `update story set choices = case
       when json_remove(json_extract(choices, '$.narrator'), '$.hat') = '{}'
         then json_remove(choices, '$.narrator')
       else json_set(choices, '$.narrator', json_remove(json_extract(choices, '$.narrator'), '$.hat'))
     end
     where kind = 'story' and json_extract(choices, '$.narrator.hat') = ?1`,
    hat,
  ),
]
/** The bindings to a provider's models it no longer lists; all of them once it is gone (roles and stories). */
export const unboundSteps = (provider: string, listed: readonly string[] = []): Step[] => [
  ...clearedWorks(
    "model",
    `(value->>'$.model.provider' is ?1 and value->>'$.model.model' not in (select value from json_each(?2)))`,
    provider,
    JSON.stringify(listed),
  ),
  run(
    `update story set choices = case
       when json_remove(json_extract(choices, '$.narrator'), '$.model') = '{}'
         then json_remove(choices, '$.narrator')
       else json_set(choices, '$.narrator', json_remove(json_extract(choices, '$.narrator'), '$.model'))
     end
     where kind = 'story'
       and json_extract(choices, '$.narrator.model.provider') is ?1
       and json_extract(choices, '$.narrator.model.model') not in (select value from json_each(?2))`,
    provider,
    JSON.stringify(listed),
  ),
]
/** Every tool granted of an MCP server, taken back. */
export const revokedSteps = (server: string) =>
  clearedRoles(
    run(
      `with kept(role,list) as (
        select role, (select json_group_array(json(value)) from json_each(a.json,'$.externalMcp') where value->>'serverId'<>?1)
        from agent_role a
        where exists (select 1 from json_each(a.json,'$.externalMcp') where value->>'serverId'=?1)
      )
      update agent_role set json=case when list='[]' then json_remove(json,'$.externalMcp')
        else json_set(json,'$.externalMcp',json(list)) end
      from kept where kept.role=agent_role.role`,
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
    read: (id: string): AgentDelta => parse<AgentDelta>(db.query<{ json: string }, [string]>(deltaSql).get(id)) ?? {},
    list: (): Record<string, AgentDelta> => {
      const current = version()
      const [deltas, budgets] = readBatch(db, [rows("select role,json from agent_role"), rows(budgetSql)]).map(objects)
      prefetched = { version: current, budget: budgets[0] ?? null }
      return Object.fromEntries(deltas.map(({ role, json }) => [role as string, JSON.parse(json as string)]))
    },
    /** A role's settings put down as they are, with no check and no receipt: a first start's seed. The player's and the
     *  catalog's writes go through the kernel (runtime catalog/writes.ts). */
    write: (id: string, delta: AgentDelta) => {
      batch(db, [agentStep(id, delta)])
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
