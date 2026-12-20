import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { gcSteps, unreachableBeforeToolRefs } from "./sqlite-queries.ts"
// #348 Cut 3: the stage policy (runtime plan.ts) is the only switch. A story's dreaming switch (0, 1 or null) becomes
// its policy (`{"dream":false}`, `{"dream":true}` or null) and the column goes; a card's `memory.dreaming` becomes
// `pipeline.dream` (one the card already declares wins), and `memory`, which held nothing else, goes. A card's anchor
// is cut the same way, so a card nobody edited stays clean and a pin still reverts to what it held.

/** A card's json without `memory`, its `dreaming` (if any) moved to `pipeline.dream`. */
const moved = ({ memory, ...card }: Record<string, unknown>): Record<string, unknown> => {
  const dreaming = (memory as { dreaming?: unknown } | null)?.dreaming
  if (typeof dreaming !== "boolean") return card
  const pipeline = (card["pipeline"] ?? {}) as Record<string, unknown>
  return { ...card, pipeline: { ...pipeline, dream: pipeline["dream"] ?? dreaming } }
}

/** Under packages/app every statement is a synchronous request over the page's /__db bridge (docs/standards/app.md),
 *  so the step is a fixed number of them, whatever the library holds: one read of every card and card anchor that has
 *  a `memory`, the moves (and the anchors' new hashes) computed here, then each table written once from a JSON array. */
export function migrateStoryPolicy(db: Database) {
  db.exec(`alter table story add column policy text;
    update story set policy = case dreaming when 0 then '{"dream":false}' when 1 then '{"dream":true}' end
      where dreaming is not null;
    alter table story drop column dreaming;`)
  const rows = db
    .query<{ anchor: number; id: string; json: string; edited: number | null; at: number | null }, []>(
      `select 0 as anchor, id, json, null as edited, null as at from card where json_type(json, '$.memory') is not null
      union all
      select 1, c.entity_id, b.body, c.origin_edited, c.updated_at from checkpoint c join blob b on b.hash = c.hash
        where c.kind = 'card' and json_type(b.body, '$.memory') is not null`,
    )
    .all()
  const card = (r: (typeof rows)[number]) => moved(JSON.parse(r.json) as Record<string, unknown>)
  const cards = rows.filter((r) => !r.anchor).map((r) => ({ id: r.id, json: JSON.stringify(card(r)) }))
  const anchors = rows
    .filter((r) => r.anchor)
    .map((r) => ({
      id: r.id,
      edited: r.edited ? 1 : 0,
      at: r.at,
      ...checkpointObject(checkpointValue("card", card(r))),
    }))
  if (cards.length)
    db.query(
      `update card set json = (select json_extract(value, '$.json') from json_each(?1) where json_extract(value, '$.id') = card.id)
        where id in (select json_extract(value, '$.id') from json_each(?1))`,
    ).run(JSON.stringify(cards))
  if (!anchors.length) return
  const json = JSON.stringify(anchors)
  db.query(
    `insert or ignore into blob(hash, encoding, body, byte_len, created_at)
      select json_extract(value, '$.hash'), 'utf8', json_extract(value, '$.body'), json_extract(value, '$.size'), ?2
      from json_each(?1)`,
  ).run(json, Date.now())
  db.query(
    `insert or replace into checkpoint(kind, entity_id, hash, origin_edited, updated_at)
      select 'card', json_extract(value, '$.id'), json_extract(value, '$.hash'), json_extract(value, '$.edited'),
        json_extract(value, '$.at')
      from json_each(?1)`,
  ).run(json)
  db.exec(
    gcSteps(64, unreachableBeforeToolRefs)
      .map((s) => s.sql)
      .join(";\n"),
  )
}

/** The defaults as v33 knew them, frozen here: the step means what it meant whatever the runtime's budget says now. */
const V33 = { ceiling: 48_000, context: 128_000 } as const

/** #348 Cut 4: the window's budget is the player's own ceiling in tokens beside what the narrate model holds, no longer a
 *  share of the model's context. A story kept its own then (`story.budget`, null: the install's; v34 drops it). The
 *  install's `foldThreshold` becomes the ceiling that share resolved to on the narrate model the routing names now, as
 *  the share cut it (`ceilingOf`): a share of 1 (never cut) leaves it to the model, and one that resolved to the default
 *  ceiling of the day is dropped, so the install follows the default. */
export function migrateWindowBudget(db: Database) {
  db.exec("alter table story add column budget text")
  const stored = db.query<{ json: string }, []>("select json from routing where id = 1").get()
  if (!stored) return
  const { foldThreshold, ...routing } = JSON.parse(stored.json) as Record<string, unknown>
  if (foldThreshold === undefined) return
  const ratio = typeof foldThreshold === "number" && Number.isFinite(foldThreshold) ? foldThreshold : 0.5
  const ceiling = ratio >= 1 ? null : ceilingOf(Math.max(0.1, ratio), narrateContext(db, routing))
  db.query("update routing set json = ? where id = 1").run(
    JSON.stringify(ceiling === V33.ceiling ? routing : { ...routing, budget: { ceiling } }),
  )
}
type Pair = { provider?: unknown; model?: unknown }
/** The context the narrate pair's model entry declares, if any. */
const narrateContext = (db: Database, routing: Record<string, unknown>): number | undefined => {
  const pair = ((routing["stages"] as { narrate?: Pair } | undefined)?.narrate ?? routing["default"]) as
    | Pair
    | undefined
  if (typeof pair?.provider !== "string") return undefined
  const p = db.query<{ json: string }, [string]>("select json from provider where id = ?").get(pair.provider)
  const models = p ? ((JSON.parse(p.json) as { models?: { id: string; contextTokens?: number }[] }).models ?? []) : []
  return models.find((m) => m.id === pair.model)?.contextTokens
}
/** What the old fold made of a share under 1: the share of the context, less a reserve, under the old 48K cap. */
const ceilingOf = (ratio: number, context: number = V33.context) => {
  const share = Math.floor(context * ratio)
  return Math.max(1, Math.min(V33.ceiling, share - Math.min(8_000, Math.floor(share * 0.25))))
}

/** #350, one step: the install's ceiling (`routing.budget`) is the only one, the recent transcript's, kept in whatever
 *  shape it is stored (none: the app's default; `{ceiling: N}`: N tokens of it, a number the player typed holding as
 *  that; `{ceiling: null}`: no cap of the player's), so the routing row is not touched. A story's own ceiling goes
 *  with its column, the prose handoff goes off every node, and the context a model entry declared goes off its
 *  provider: nothing reads it, a request too large for its model being the upstream's to refuse. The calls the handoff
 *  made stay as filed: the call log is evidence that ages out on its own (sqlite-calls.ts `traced`), read by the name
 *  of the task it ran under. One request over the app's /__db bridge, whatever the library holds. */
export function migrateRecentWindow(db: Database) {
  db.exec(`alter table story drop column budget;
    update node set json = json_remove(json, '$.handoff') where json_type(json, '$.handoff') is not null;
    update provider set json = json_set(json, '$.models',
      json((select json_group_array(json_remove(value, '$.contextTokens')) from json_each(provider.json, '$.models'))))
    where exists (select 1 from json_each(provider.json, '$.models') where json_type(value, '$.contextTokens') is not null)`)
}
