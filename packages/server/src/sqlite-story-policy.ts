import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps } from "./sqlite-queries.ts"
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

export function migrateStoryPolicy(db: Database) {
  db.exec(`alter table story add column policy text;
    update story set policy = case dreaming when 0 then '{"dream":false}' when 1 then '{"dream":true}' end
      where dreaming is not null;
    alter table story drop column dreaming;`)
  const setCard = db.query("update card set json = ? where id = ?")
  for (const r of db
    .query<{ id: string; json: string }, []>("select id, json from card where json_type(json, '$.memory') is not null")
    .all())
    setCard.run(JSON.stringify(moved(JSON.parse(r.json) as Record<string, unknown>)), r.id)
  const anchors = db
    .query<{ entity_id: string; body: string; origin_edited: number; updated_at: number | null }, []>(
      "select c.entity_id,c.origin_edited,c.updated_at,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind='card' and json_type(b.body, '$.memory') is not null",
    )
    .all()
  if (!anchors.length) return
  for (const a of anchors) {
    const obj = checkpointObject(checkpointValue("card", moved(JSON.parse(a.body) as Record<string, unknown>)))
    for (const step of anchorSteps("card", a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps(64)) db.exec(step.sql)
}
