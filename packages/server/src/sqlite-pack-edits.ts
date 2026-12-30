import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { type CardId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { InvalidRequest } from "./errors.ts"
// Each interactive mutation commits in one native bridge call. Whole-asset edits check the rows used to build them.
import type { Database } from "bun:sqlite"
import {
  cleanStoryNames,
  defaultStoryChoices,
  initialPalette,
  initialProducts,
  normalizeNarratorChoice,
  type Layer,
  type Local,
  type PersonaChoice,
  type ProductRunMode,
  type StoryChoices,
  type StoryChoicesDraft,
  type StoryNarratorChoice,
  type StoryPaletteChoices,
  type StoryProductChoices,
} from "@effect-tavern/runtime/src/layer.ts"
import { uniqueAssetName, type StoredStory } from "@effect-tavern/runtime/src/library.ts"
import type { Names } from "@effect-tavern/runtime/src/names.ts"
import { batch, readBatch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { initialPackAnchor } from "./sqlite-checkpoints.ts"
import { STORY_LIST_BY_ID } from "./sqlite-queries.ts"
import { decodeStoredChoices, objects, packRow, storyRow } from "./sqlite-view.ts"

import { MissingPack } from "./errors.ts"
export { MissingPack } from "./errors.ts"

const localId = (card: CardId) => ({ id: "local", name: card, card })
type Fields = Pick<Local, "tags">
type Keys = keyof Fields

function localWrites(card: CardId, fields: Fields, keys: readonly Keys[]) {
  const steps: Step[] = [requireRow(`no card ${card}`, "select 1 from card where id=?", card)]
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
      "delete from local where card=? and not exists(select 1 from json_each(local.json) where key not in ('id','name','card'))",
      card,
    ),
  )
  return steps
}
export function writeLocal(db: Database, card: CardId, fields: Fields, keys: readonly Keys[]): Local {
  const result = batch(db, [...localWrites(card, fields, keys), rows("select json from local where card=?", card)]).at(
    -1,
  ) as { rows: string[][] }
  return result.rows.length ? JSON.parse(result.rows[0][0]) : localId(card)
}

const storedChoicesJson = ({ pack: _pack, ...rest }: StoryChoices) => JSON.stringify(rest)

const validateNarrator = (
  narrator: StoryNarratorChoice | null | undefined,
  hatRow: Record<string, unknown> | undefined,
  providerRow: Record<string, unknown> | undefined,
) => {
  if (!narrator) return
  if (typeof narrator.hat === "string" && !hatRow) throw new InvalidRequest({ message: `no hat ${narrator.hat}` })
  if (narrator.model != null) {
    if (!providerRow) throw new InvalidRequest({ message: `no provider ${narrator.model.provider}` })
    const parsed = JSON.parse(providerRow["json"] as string) as { models?: { id: string }[] }
    if (!(parsed.models ?? []).some((m) => m.id === narrator.model!.model))
      throw new InvalidRequest({ message: `provider ${narrator.model.provider}: no model ${narrator.model.model}` })
  }
}

export interface StoryPatchChange {
  title?: string | null
  starred?: boolean
  pack?: PackId | null
  persona?: PersonaChoice
  names?: Names
  palette?: StoryPaletteChoices
  products?: StoryProductChoices
  narrator?: StoryNarratorChoice | null
}

/** One story's own metadata and play choices, checked whole and written atomically in one batch. */
export function patchStory(db: Database, id: StoryId, change: StoryPatchChange): StoredStory | undefined {
  const requestedPack = typeof change.pack === "string" ? change.pack : null
  const requestedPersona = change.persona?.kind === "persona" ? change.persona.id : null
  const requestedHat = typeof change.narrator?.hat === "string" ? change.narrator.hat : null
  const requestedProvider = change.narrator?.model != null ? change.narrator.model.provider : null

  const [storyRows, packRows, personaRows, hatRows, providerRows] = readBatch(db, [
    rows(
      "select s.id, s.card, s.pack, s.persona, s.choices, c.json as cardJson from story s left join card c on c.id=s.card where s.id=? and s.kind='story'",
      id,
    ),
    requestedPack !== null
      ? rows("select id, name, json from pack where id=?", requestedPack)
      : rows("select 1 where 0"),
    requestedPersona !== null ? rows("select id from persona where id=?", requestedPersona) : rows("select 1 where 0"),
    requestedHat !== null ? rows("select id from hat where id=?", requestedHat) : rows("select 1 where 0"),
    requestedProvider !== null
      ? rows("select id, json from provider where id=?", requestedProvider)
      : rows("select 1 where 0"),
  ]).map(objects)

  const current = storyRows[0]
  if (!current) return undefined

  if (requestedPack !== null && !packRows[0]) throw new InvalidRequest({ message: `no pack ${requestedPack}` })
  if (requestedPersona !== null && !personaRows[0]) throw new InvalidRequest({ message: "Invalid persona ID" })
  validateNarrator(change.narrator, hatRows[0], providerRows[0])

  const oldPack = current["pack"] == null ? null : PackId.make(current["pack"] as string, { disableChecks: true })
  const oldChoices = decodeStoredChoices(current["choices"], oldPack)
  const nextPack = change.pack !== undefined ? change.pack : oldPack
  const packChanged = change.pack !== undefined && nextPack !== oldPack
  const newPack = requestedPack !== null ? packRow(packRows[0]) : undefined
  const card = current["cardJson"] ? (JSON.parse(current["cardJson"] as string) as Pick<Card, "theaters">) : undefined

  const nextPersonaChoice = change.persona !== undefined ? change.persona : oldChoices.persona
  const nextPersonaCol = nextPersonaChoice.kind === "persona" ? nextPersonaChoice.id : null
  const nextNames = change.names !== undefined ? cleanStoryNames(change.names) : oldChoices.names
  const nextPalette: StoryPaletteChoices = packChanged
    ? { ...initialPalette(newPack), ...change.palette }
    : change.palette !== undefined
      ? { ...oldChoices.palette, ...change.palette }
      : oldChoices.palette

  let nextProducts: StoryProductChoices
  if (packChanged) {
    const base: Record<string, ProductRunMode> = { ...initialProducts(card, undefined) }
    for (const [k, v] of Object.entries(oldChoices.products)) {
      if (k.startsWith("card:")) base[k] = v
    }
    Object.assign(base, initialProducts(undefined, newPack), change.products ?? {})
    nextProducts = base
  } else if (change.products !== undefined) {
    nextProducts = { ...oldChoices.products, ...change.products }
  } else {
    nextProducts = oldChoices.products
  }

  const nextNarrator = change.narrator !== undefined ? normalizeNarratorChoice(change.narrator) : oldChoices.narrator

  const nextChoices: StoryChoices = {
    pack: nextPack,
    persona: nextPersonaChoice,
    names: nextNames,
    palette: nextPalette,
    products: nextProducts,
    ...(nextNarrator && { narrator: nextNarrator }),
  }

  const steps: Step[] = []
  if (change.title !== undefined)
    steps.push(run("update story set title=? where id=? and kind='story'", change.title, id))
  if (change.starred !== undefined)
    steps.push(run("update story set starred=? where id=? and kind='story'", change.starred ? 1 : 0, id))
  const choicesMoved =
    change.pack !== undefined ||
    change.persona !== undefined ||
    change.names !== undefined ||
    change.palette !== undefined ||
    change.products !== undefined ||
    change.narrator !== undefined
  if (choicesMoved) {
    steps.push(
      run(
        "update story set pack=?, persona=?, choices=? where id=? and kind='story'",
        nextPack,
        nextPersonaCol,
        storedChoicesJson(nextChoices),
        id,
      ),
    )
  }

  const read = batch(db, [...steps, rows(STORY_LIST_BY_ID, id)]).at(-1)
  const [row] = objects(read)
  return row && storyRow(row)
}

export function newStory(db: Database, cardId: CardId, draft?: StoryChoicesDraft): StoryId {
  const explicitPack = draft?.pack !== undefined
  const requestedPack = typeof draft?.pack === "string" ? draft.pack : null
  const requestedPersona = draft?.persona?.kind === "persona" ? draft.persona.id : null
  const requestedHat = typeof draft?.narrator?.hat === "string" ? draft.narrator.hat : null
  const requestedProvider = draft?.narrator?.model != null ? draft.narrator.model.provider : null

  const [cardRows, defaultRows, packRows, personaRows, hatRows, providerRows] = readBatch(db, [
    rows("select json from card where id=?", cardId),
    rows(
      "select (select pack from pack_default where id=1) as pack, (select persona from persona_default where id=1) as persona",
    ),
    explicitPack
      ? requestedPack !== null
        ? rows("select id, name, json from pack where id=?", requestedPack)
        : rows("select 1 where 0")
      : rows("select id, name, json from pack where id=(select pack from pack_default where id=1)"),
    requestedPersona !== null ? rows("select id from persona where id=?", requestedPersona) : rows("select 1 where 0"),
    requestedHat !== null ? rows("select id from hat where id=?", requestedHat) : rows("select 1 where 0"),
    requestedProvider !== null
      ? rows("select id, json from provider where id=?", requestedProvider)
      : rows("select 1 where 0"),
  ]).map(objects)

  const cardRow = cardRows[0]
  if (!cardRow) throw new InvalidRequest({ message: `no card ${cardId}` })
  if (requestedPack !== null && !packRows[0]) throw new InvalidRequest({ message: `no pack ${requestedPack}` })
  if (requestedPersona !== null && !personaRows[0]) throw new InvalidRequest({ message: "Invalid persona ID" })
  validateNarrator(draft?.narrator, hatRows[0], providerRows[0])

  const card = JSON.parse(cardRow["json"] as string) as Pick<Card, "persona" | "theaters">
  const pack = packRows[0] ? packRow(packRows[0]) : undefined
  const defaultPersona =
    defaultRows[0]?.["persona"] == null
      ? null
      : PersonaId.make(defaultRows[0]["persona"] as string, { disableChecks: true })

  const choices = defaultStoryChoices(card, pack, defaultPersona, draft)
  const personaCol = choices.persona.kind === "persona" ? choices.persona.id : null
  const result = db
    .query("insert into story(card,updated,persona,pack,choices) values(?,?,?,?,?) returning id")
    .get(cardId, Date.now(), personaCol, choices.pack, storedChoicesJson(choices)) as { id: number } | null
  if (!result) throw new InvalidRequest({ message: `no card ${cardId}` })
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
