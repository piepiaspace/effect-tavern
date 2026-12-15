import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps } from "./sqlite-queries.ts"
// v29 (#343): the off-stage director is gone. A card's `director` (its playbook with it), a node's stage notebook, its
// `direction`, and its `direct` stage outcome are dropped whole; a map left with no stage is no map. A card's anchor is
// cut the same way, so a card nobody edited stays clean and a pin still reverts to what it held.

const CUT_SQL = `update card set json = json_remove(json, '$.director') where json_type(json, '$.director') is not null;
update node set json = json_remove(json, '$.notebook', '$.notebookEdited', '$.stages.direct', '$.direction')
  where json_type(json, '$.notebook') is not null or json_type(json, '$.notebookEdited') is not null
    or json_type(json, '$.stages.direct') is not null or json_type(json, '$.direction') is not null;
update node set json = json_remove(json, '$.stages') where json(json_extract(json, '$.stages')) = '{}';`

export function migrateCutDirector(db: Database) {
  db.exec(CUT_SQL)
  const anchors = db
    .query<{ entity_id: string; body: string; origin_edited: number; updated_at: number | null }, []>(
      "select c.entity_id,c.origin_edited,c.updated_at,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind='card' and json_type(b.body, '$.director') is not null",
    )
    .all()
  if (!anchors.length) return
  for (const a of anchors) {
    const { director: _director, ...card } = JSON.parse(a.body) as Record<string, unknown>
    const obj = checkpointObject(checkpointValue("card", card))
    for (const step of anchorSteps("card", a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps(64)) db.exec(step.sql)
}
