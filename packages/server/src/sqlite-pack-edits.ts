// Each interactive mutation commits in one native bridge call. Whole-asset edits check the rows used to build them.
import type { Database } from "bun:sqlite"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import { batch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { initialPackAnchor } from "./sqlite-checkpoints.ts"

export class MissingPack extends Error {
  constructor(readonly id: string) {
    super("no pack " + id)
  }
}
const builtin = "coalesce(json_extract(c.origin,'$.via'),'file')='builtin'"
export const localValue = `case when ${builtin} then json_remove(l.json,'$.pack') else l.json end`
const globalPack = "(select pack from pack_default where id=1)"
const currentPack = `case when ${builtin} or json_type(l.json,'$.pack') is null then ${globalPack} else json_extract(l.json,'$.pack') end`
const packOfCard = `select ${currentPack} from card c left join local l on c.id=l.card where c.id=story.card`
const emptyStory = "not exists(select 1 from node where node.story=story.id)"
const requiredPack = (id: string) => requireRow(`no pack ${id}`, "select 1 from pack where id=?", id)
const requiredStory = (id: number) => requireRow(`no story ${id}`, "select 1 from story where id=?", id)
const localId = (card: string) => ({ id: "local", name: card, card })
type Fields = Pick<Local, "pack" | "persona" | "tags" | "names">
type Keys = keyof Fields

function localWrites(card: string, fields: Fields, keys: readonly Keys[], reuseStory?: number) {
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
  card: string,
  fields: Fields,
  keys: readonly Keys[],
  reuseStory?: number,
): Local {
  const result = batch(db, [
    ...localWrites(card, fields, keys, reuseStory),
    rows("select json from local where card=?", card),
  ]).at(-1) as { rows: string[][] }
  return result.rows.length ? JSON.parse(result.rows[0][0]) : localId(card)
}
export function selectStoryPack(db: Database, id: number, pack?: string | null) {
  batch(db, [
    requiredStory(id),
    ...(typeof pack === "string" ? [requiredPack(pack)] : []),
    pack === undefined
      ? run(`update story set pack=${globalPack} where id=?`, id)
      : run("update story set pack=? where id=?", pack, id),
  ])
}
/** A card page can reuse its existing row only until the first node is written. */
export function useCardPack(db: Database, story: number) {
  const result = db
    .query(`update story set pack=(${packOfCard}) where id=? and ${emptyStory}
    and exists(select 1 from card c where c.id=story.card and not (${builtin}))`)
    .run(story)
  return result.changes > 0
}
export function newStory(db: Database, card: string) {
  const result = db
    .query(`insert into story(card,updated,persona,yields,pack)
    select c.id,?,case when json_type(l.json,'$.persona') is not null then json_extract(l.json,'$.persona')
      when json_extract(c.json,'$.hasPlayerCharacter')=0 or trim(coalesce(json_extract(c.json,'$.persona.name'),''))!=''
      or trim(coalesce(json_extract(c.json,'$.persona.text'),''))!='' then null else (select persona from persona_default where id=1) end,
    json_type(l.json,'$.persona') is null, ${currentPack} from card c left join local l on l.card=c.id where c.id=? returning id`)
    .get(Date.now(), card) as { id: number } | null
  if (!result) throw new Error(`no card ${card}`)
  return result.id
}

export function packSteps(pack: Layer) {
  const { id, name, ...body } = pack
  return [
    run("insert or replace into pack(id,name,json) values(?,?,?)", id, name, JSON.stringify(body)),
    ...initialPackAnchor(id, checkpointObject(checkpointValue("pack", pack))),
  ]
}
type Scope = { story?: number; card?: string; reuseStory?: number }
type Update<T> = { write: Layer[]; result: T; fork?: Scope }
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
      if (!found?.json) throw new MissingPack(id)
      return found
    })
    const { write, result, fork } = build(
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
    if (fork?.story !== undefined)
      steps.push(requiredStory(fork.story), run("update story set pack=? where id=?", write[0].id, fork.story))
    if (fork?.card !== undefined)
      steps.push(
        requireRow(
          "select a free chat story to fork its pack",
          `select 1 where not exists(select 1 from card c where c.id=? and ${builtin})`,
          fork.card,
        ),
        ...localWrites(fork.card, { pack: write[0].id }, ["pack"], fork.reuseStory),
      )
    try {
      batch(db, steps)
      return result
    } catch (e) {
      if (!(e instanceof Error) || e.message !== stale) throw e
    }
  }
}
