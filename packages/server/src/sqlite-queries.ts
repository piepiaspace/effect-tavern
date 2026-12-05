// Library queries shared with the read-only doctor command.
import { run, type Step } from "./sqlite-batch.ts"
export const STORY_ROW =
  "select s.id, s.card, s.persona, s.pack, s.yields, s.title, c.title as cardTitle from story s left join card c on c.id = s.card where s.id = ?"
/** Stories (`?1` a card, or every card's when null; `?2` one story alone, or all) as sqlite.ts `stories.list` tells. */
export const STORY_LIST = `select s.id, s.card, s.title, s.starred, s.persona, s.pack, s.updated, s.turns, s.last_input as last
   from story s
   where (?1 is null or s.card = ?1) and (?2 is null or s.id = ?2)
   order by s.updated desc, s.id desc`

export const unreachable =
  "not exists (select 1 from checkpoint where hash = blob.hash) and not exists (select 1 from call_ref where hash = blob.hash)"

export function gcSteps(pages = 64): Step[] {
  const steps: Step[] = [{ mode: "exec", sql: `delete from blob where ${unreachable}` }]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}

export function gcHashesSteps(hashes: readonly string[], pages = 64): Step[] {
  if (!hashes.length) return []
  const steps: Step[] = [
    run(`delete from blob where hash in (select value from json_each(?)) and ${unreachable}`, JSON.stringify(hashes)),
  ]
  if (Number.isSafeInteger(pages) && pages > 0) steps.push({ mode: "exec", sql: `pragma incremental_vacuum(${pages})` })
  return steps
}
