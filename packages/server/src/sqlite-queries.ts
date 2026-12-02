// Library queries shared with the read-only doctor command.
import type { Step } from "./sqlite-batch.ts"
export const STORY_ROW =
  "select s.id, s.card, s.persona, s.pack, s.yields, s.title, c.title as cardTitle from story s left join card c on c.id = s.card where s.id = ?"
/** Stories (`?1` a card, or every card's when null; `?2` one story alone, or all) as sqlite.ts `stories.list` tells. */
export const STORY_LIST = `with recursive line(story, id, parent, text, note, invocations) as (
     select s.id, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke'))
       from story s join node n on n.story = s.id and n.id = s.head
       where (?1 is null or s.card = ?1) and (?2 is null or s.id = ?2)
     union all
     select l.story, n.id, n.parent, json_extract(n.json, '$.input.text'), json_extract(n.json, '$.input.note'), json_array_length(json_extract(n.json, '$.input.invoke'))
       from node n join line l on n.story = l.story and n.id = l.parent),
   turns as (
     select story, count(*) as turns, max(id) as last from line
       where text != '' or note is not null or invocations > 0 group by story)
   select s.id, s.card, s.title, s.starred, s.persona, s.pack, s.updated, coalesce(t.turns, 0) as turns,
     (select json_extract(json, '$.input') from node where story = s.id and id = t.last) as last
   from story s left join turns t on t.story = s.id
   where (?1 is null or s.card = ?1) and (?2 is null or s.id = ?2) order by s.updated desc, s.id desc`

export const unreachable =
  "not exists (select 1 from checkpoint where hash = blob.hash) and not exists (select 1 from call_ref where hash = blob.hash)"

export function gcSteps(pages = 64): Step[] {
  const steps: Step[] = [{ mode: "exec", sql: `delete from blob where ${unreachable}` }]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}
