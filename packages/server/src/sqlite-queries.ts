// Library queries shared with the read-only doctor command.
import { run, type Step } from "./sqlite-batch.ts"

export type Row = Record<string, unknown>
export const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)

export const STORY_ROW =
  "select s.id, s.card, s.persona, s.pack, s.yields, s.policy, s.budget, s.title, c.title as cardTitle from story s left join card c on c.id = s.card where s.id = ?"
const STORY_LIST_COLS =
  "select s.id, s.card, s.title, s.starred, s.persona, s.pack, s.policy, s.budget, s.updated, s.turns, s.last_input as last from story s"
/** All stories in display order (uses `story_updated_id`). */
export const STORY_LIST = `${STORY_LIST_COLS} order by s.updated desc, s.id desc`
/** One card's stories in display order (uses `story_card_updated`). */
export const STORY_LIST_BY_CARD = `${STORY_LIST_COLS} where s.card = ? order by s.updated desc, s.id desc`
/** One story row by primary key (uses `story` PK). */
export const STORY_LIST_BY_ID = `${STORY_LIST_COLS} where s.id = ?`
/** One story row constrained to a card (uses `story` PK). */
export const STORY_LIST_BY_CARD_AND_ID = `${STORY_LIST_COLS} where s.id = ? and s.card = ?`

/** What kept a blob before v28 gave notes their own edge: the migrations below it, and the doctor on such a file. */
export const unreachableBeforeNotes =
  "not exists (select 1 from checkpoint where hash = blob.hash) and not exists (select 1 from call_ref where hash = blob.hash)"
export const unreachable = `${unreachableBeforeNotes} and not exists (select 1 from note_ref where hash = blob.hash)`

export function gcSteps(pages = 64, unreachable_ = unreachable): Step[] {
  const steps: Step[] = [run(`delete from blob where ${unreachable_}`)]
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
