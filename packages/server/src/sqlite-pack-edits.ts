import { type CardId, type PackId, type PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { InvalidRequest } from "./errors.ts"
// Each interactive mutation commits in one native bridge call. Whole-asset edits check the rows used to build them.
import type { Database } from "bun:sqlite"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import { batch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { initialPackAnchor } from "./sqlite-checkpoints.ts"
import { STORY_LIST_BY_ID } from "./sqlite-queries.ts"
import { objects, storyRow } from "./sqlite-view.ts"
import type { StoredStory } from "@effect-tavern/runtime/src/library.ts"
import { PIPELINE_STAGES, type PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { WindowSetting } from "@effect-tavern/runtime/src/budget.ts"

import { MissingPack } from "./errors.ts"
export { MissingPack } from "./errors.ts"
const builtin = "coalesce(json_extract(c.origin,'$.via'),'file')='builtin'"
export const localValue = `case when ${builtin} then json_remove(l.json,'$.pack') else l.json end`
const globalPack = "(select pack from pack_default where id=1)"
const currentPack = `case when ${builtin} or json_type(l.json,'$.pack') is null then ${globalPack} else json_extract(l.json,'$.pack') end`
const packOfCard = `select ${currentPack} from card c left join local l on c.id=l.card where c.id=story.card`
const emptyStory = "not exists(select 1 from node where node.story=story.id)"
const requiredPack = (id: PackId) => requireRow(`no pack ${id}`, "select 1 from pack where id=?", id)
// the card (`c`) gives the player their persona, or has no player character: a following story wears no library persona
const cardOwnsPersona = `json_extract(c.json,'$.hasPlayerCharacter')=0 or trim(coalesce(json_extract(c.json,'$.persona.name'),''))!=''
      or trim(coalesce(json_extract(c.json,'$.persona.text'),''))!=''`
const defaultPersona = "(select persona from persona_default where id=1)"
const localId = (card: CardId) => ({ id: "local", name: card, card })
type Fields = Pick<Local, "pack" | "persona" | "tags" | "names">
type Keys = keyof Fields

function localWrites(card: CardId, fields: Fields, keys: readonly Keys[], reuseStory?: StoryId) {
  const steps: Step[] = [requireRow(`no card ${card}`, "select 1 from card where id=?", card)]
  if (keys.includes("pack") && typeof fields.pack === "string") steps.push(requiredPack(fields.pack))
  const args: string[] = []
  let json = `json_remove(json,${keys.map((k) => "'$." + k + "'").join(",")})`
  for (const k of keys) {
    if (fields[k] === undefined) continue
    json = `json_set(${json},'$.${k}',json(?))`
    args.push(JSON.stringify(fields[k]))
  }
  steps.push(
    run("insert or ignore into local(card,json) values(?,?)", card, JSON.stringify(localId(card))),
    run(`update local set json=${json} where card=?`, ...args, card),
    run(
      `update local set json=json_remove(json,'$.pack') where card=? and json_type(json,'$.pack') is not null and exists(select 1 from card c where c.id=local.card and ${builtin})`,
      card,
    ),
    run(
      "delete from local where card=? and not exists(select 1 from json_each(local.json) where key not in ('id','name','card'))",
      card,
    ),
  )
  if (reuseStory !== undefined && keys.includes("pack"))
    steps.push(run(`update story set pack=(${packOfCard}) where id=? and card=? and ${emptyStory}`, reuseStory, card))
  return steps
}
export function writeLocal(
  db: Database,
  card: CardId,
  fields: Fields,
  keys: readonly Keys[],
  reuseStory?: StoryId,
): Local {
  const result = batch(db, [
    ...localWrites(card, fields, keys, reuseStory),
    rows("select json from local where card=?", card),
  ]).at(-1) as { rows: string[][] }
  return result.rows.length ? JSON.parse(result.rows[0][0]) : localId(card)
}
/** One story's own metadata, as library.ts `stories.patch` has checked it: every write and the row read back in one
 *  batch, so all of it lands or none. A pack, or a persona `checkPersona` names, must be here, unless the story is not:
 *  then nothing is written and no row comes back (the caller's 404). `follow` puts the story back on its card's persona
 *  or the install's default, the rule `newStory` snapshots. */
export function patchStory(
  db: Database,
  id: StoryId,
  change: {
    title?: string | null
    starred?: boolean
    persona?: PersonaId | null
    pack?: PackId | null
    follow?: true
    policy?: PipelinePolicy | null
    budget?: WindowSetting | null
  },
  checkPersona: boolean,
): StoredStory | undefined {
  const orNoStory = "or not exists(select 1 from story where id=?2)"
  const steps: Step[] = []
  if (typeof change.pack === "string")
    steps.push(requireRow(`no pack ${change.pack}`, `select 1 from pack where id=?1 ${orNoStory}`, change.pack, id))
  if (checkPersona && typeof change.persona === "string")
    steps.push(requireRow("Invalid persona ID", `select 1 from persona where id=?1 ${orNoStory}`, change.persona, id))
  if (change.pack !== undefined) steps.push(run("update story set pack=? where id=?", change.pack, id))
  if (change.title !== undefined) steps.push(run("update story set title=? where id=?", change.title, id))
  if (change.starred !== undefined) steps.push(run("update story set starred=? where id=?", change.starred ? 1 : 0, id))
  if (change.policy !== undefined) {
    const declared = change.policy && PIPELINE_STAGES.some((stage) => change.policy![stage] !== undefined)
    steps.push(run("update story set policy=? where id=?", declared ? JSON.stringify(change.policy) : null, id))
  }
  if (change.budget !== undefined)
    steps.push(run("update story set budget=? where id=?", change.budget && JSON.stringify(change.budget), id))
  if (change.persona !== undefined)
    steps.push(run("update story set persona=?, yields=0 where id=?", change.persona, id))
  if (change.follow)
    steps.push(
      run(
        `update story set persona=(select case when ${cardOwnsPersona} then null else ${defaultPersona} end
          from card c where c.id=story.card), yields=1 where id=?`,
        id,
      ),
    )
  const read = batch(db, [...steps, rows(STORY_LIST_BY_ID, id)]).at(-1)
  const [row] = objects(read)
  return row && storyRow(row)
}
/** A card page can reuse its existing row only until the first node is written. */
export function useCardPack(db: Database, story: StoryId) {
  const result = db
    .query(`update story set pack=(${packOfCard}) where id=? and ${emptyStory}
    and exists(select 1 from card c where c.id=story.card and not (${builtin}))`)
    .run(story)
  return result.changes > 0
}
export function newStory(db: Database, card: CardId) {
  const result = db
    .query(`insert into story(card,updated,persona,yields,pack)
    select c.id,?,case when json_type(l.json,'$.persona') is not null then json_extract(l.json,'$.persona')
      when ${cardOwnsPersona} then null else ${defaultPersona} end,
    json_type(l.json,'$.persona') is null, ${currentPack} from card c left join local l on l.card=c.id where c.id=? returning id`)
    .get(Date.now(), card) as { id: number } | null
  if (!result) throw new InvalidRequest({ message: `no card ${card}` })
  return StoryId.make(result.id)
}

export function packSteps(pack: Layer) {
  const { id, name, ...body } = pack
  return [
    run("insert or replace into pack(id,name,json) values(?,?,?)", id, name, JSON.stringify(body)),
    ...initialPackAnchor(id, checkpointObject(checkpointValue("pack", pack))),
  ]
}
type Update<T> = { write: Layer[]; result: T }
export function editPacks<T>(
  db: Database,
  ids: string[],
  needsName: boolean,
  build: (packs: Layer[], nameFor: (base: string) => string) => Update<T>,
): T {
  const touched = "id in (select value from json_each(?1))"
  const snapshot = needsName
    ? `select id,name,case when ${touched} then json end as json from pack`
    : `select id,name,json from pack where ${touched}`
  const stale = "writing pack changed concurrently"
  for (;;) {
    const snapshots = db
      .query<{ id: string; name: string; json: string | null }, [string]>(snapshot)
      .all(JSON.stringify(ids))
    const observed = ids.map((id) => {
      const found = snapshots.find((p) => p.id === id)
      if (!found?.json) throw new MissingPack({ id })
      return found
    })
    const { write, result } = build(
      observed.map((p) => ({ ...JSON.parse(p.json!), id: p.id, name: p.name })),
      (base) => uniqueAssetName(snapshots, base),
    )
    const steps = observed.map((p) =>
      requireRow(stale, "select 1 from pack where id=? and name=? and json=?", p.id, p.name, p.json),
    )
    for (const p of write) {
      if (ids.includes(p.id)) {
        const { id, name, ...body } = p
        steps.push(run("update pack set name=?, json=? where id=?", name, JSON.stringify(body), id))
      } else {
        steps.push(
          requireRow(stale, "select 1 where not exists(select 1 from pack where id=? or trim(name)=?)", p.id, p.name),
          ...packSteps(p),
        )
      }
    }
    try {
      batch(db, steps)
      return result
    } catch (e) {
      if (!(e instanceof Error) || e.message !== stale) throw e
    }
  }
}
