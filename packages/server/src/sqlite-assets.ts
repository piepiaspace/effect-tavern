// The player's assets by name: personas, hats and packs, each anchored by its checkpoint (sqlite-checkpoints.ts) and
// deleted with it, the install's default persona and pack marked beside them, and the player's row on each card
// (`local`). A delete takes what names the asset with it: a story's or a local row's pick, the default's mark, a local
// row left with nothing in it.
import { CardId, HatId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import type { Persona } from "@effect-tavern/runtime/src/library.ts"
import type { Database } from "bun:sqlite"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { batch, rows, run, type Step } from "./sqlite-batch.ts"
import { initialAnchor } from "./sqlite-checkpoints.ts"
import { editPacks, localValue, packSteps, writeLocal } from "./sqlite-pack-edits.ts"
import { gcSteps } from "./sqlite-queries.ts"
import { objects, packRow, personaRow } from "./sqlite-view.ts"

type Row = Record<string, unknown>
const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)
const packListMarkedSql =
  "select p.id, p.name, p.json, case when d.pack = p.id then 1 else 0 end as is_default from pack p left join pack_default d on d.id = 1 order by p.name, p.id"
const personaListMarkedSql =
  "select p.id, p.name, p.json, case when d.persona = p.id then 1 else 0 end as is_default from persona p left join persona_default d on d.id = 1 order by p.name, p.id"
const hatListSql = "select id, name, json from hat order by name, id"
const markedPackRow = (r: Row): Layer & { default?: true } =>
  r["is_default"] ? { ...packRow(r), default: true } : packRow(r)
const markedPersonaRow = (r: Row): Persona => (r["is_default"] ? { ...personaRow(r), default: true } : personaRow(r))
const hatRow = (r: Row): Hat => ({
  ...(JSON.parse(r["json"] as string) as Hat),
  id: HatId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
})
/** A table of named records: the json column holds the record without its id and name, the row's own columns. Listed
 *  by name, then id: `insert or replace` gives a rewritten row a new rowid, so ties must not fall to the scan order. */
// Existing TEXT keys retain their spelling, including whitespace accepted by earlier versions.
export const named = <T extends { id: string; name: string }>(
  db: Database,
  table: string,
  idSchema: { make: (s: string, options: { disableChecks: true }) => T["id"] },
) => {
  const q = (sql: string) => db.query(sql)
  return {
    list: (): T[] =>
      (q(`select id, name, json from ${table} order by name, id`).all() as Row[]).map(
        (r) =>
          ({
            ...parse<object>(r)!,
            id: idSchema.make(r["id"] as string, { disableChecks: true }),
            name: r["name"] as string,
          }) as T,
      ),
    get: (id: string): T | undefined => {
      const r = q(`select id, name, json from ${table} where id = ?`).get(id) as Row | null
      return r
        ? ({
            ...parse<object>(r)!,
            id: idSchema.make(r["id"] as string, { disableChecks: true }),
            name: r["name"] as string,
          } as T)
        : undefined
    },
    put: ({ id, name, ...rest }: T) =>
      void q(`insert or replace into ${table} (id, name, json) values (?, ?, ?)`).run(id, name, JSON.stringify(rest)),
    del: (id: T["id"]) => void q(`delete from ${table} where id = ?`).run(id),
  }
}
/** An asset's row gone, with its checkpoint and what `related` takes along, and the objects nothing holds now. */
export const removeAssetSteps = (
  kind: "card" | "hat" | "pack" | "persona",
  id: string,
  related: Step[] = [],
): Step[] => [
  ...related,
  run(`delete from ${kind} where id=?`, id),
  run("delete from checkpoint where entity_id=? and kind=?", id, kind),
  ...gcSteps(),
]
const removeEmptyLocals = () =>
  run("delete from local where not exists (select 1 from json_each(local.json) where key not in ('id','name','card'))")
const putNamedSteps = (kind: "hat" | "persona", id: string, name: string, json: string, value: unknown): Step[] => [
  ...initialAnchor(kind, id, checkpointObject(checkpointValue(kind, value))),
  run(`insert or replace into ${kind}(id,name,json) values(?,?,?)`, id, name, json),
]
const personaDelRelated = (id: string): Step[] => [
  run("delete from persona_default where persona=?", id),
  run("update story set persona=null,yields=1 where persona=?", id),
  run("update local set json=json_remove(json,'$.persona') where json_extract(json,'$.persona')=?", id),
  removeEmptyLocals(),
]
const packDelRelated = (id: string): Step[] => [
  run("delete from pack_default where pack=?", id),
  run("update story set pack=null where pack=?", id),
  run("update local set json=json_remove(json,'$.pack') where json_extract(json,'$.pack')=?", id),
  removeEmptyLocals(),
]

export const assetStores = (db: Database) => {
  const q = (sql: string) => db.query(sql)
  const removeAsset = (kind: "hat" | "pack" | "persona", id: string, related: Step[] = []) => {
    batch(db, removeAssetSteps(kind, id, related))
  }
  const putNamed = (kind: "hat" | "persona", id: string, name: string, json: string, value: unknown) => {
    batch(db, putNamedSteps(kind, id, name, json, value))
  }
  return {
    /** The player on each card, a row a card, decoded at the wire (serve.ts). */
    locals: {
      edit: writeLocal.bind(null, db),
      del: (card: string) => void q("delete from local where card=?").run(card),
      get: (card: string): Local | undefined =>
        parse<Local>(
          q(`select ${localValue} as json from local l left join card c on c.id=l.card where l.card=?`).get(
            card,
          ) as Row | null,
        ),
      list: (): Local[] =>
        (q(`select ${localValue} as json from local l left join card c on c.id=l.card`).all() as Row[]).map((r) =>
          parse<Local>(r)!,
        ),
      all: (): Record<string, Local> => {
        const out: Record<string, Local> = {}
        for (const r of q(
          `select c.id, ${localValue} as json from card c left join local l on l.card = c.id order by c.title`,
        ).all() as Row[]) {
          const id = CardId.make(r["id"] as string, { disableChecks: true })
          out[id] = parse<Local>(r) ?? { id: "local", name: id, card: id }
        }
        return out
      },
      put: (l: Local) =>
        void q("insert or replace into local (card, json) values (?, ?)").run(l.card, JSON.stringify(l)),
    },
    personas: {
      list: (): Persona[] => (q("select id, name, json from persona order by name, id").all() as Row[]).map(personaRow),
      listMarked: (): Persona[] => (q(personaListMarkedSql).all() as Row[]).map(markedPersonaRow),
      get: (id: string): Persona | undefined => {
        const r = q("select id, name, json from persona where id = ?").get(id) as Row | null
        return r ? personaRow(r) : undefined
      },
      put: (p: Persona) => putNamed("persona", p.id, p.name, JSON.stringify(p.text), p),
      putAndList: ({ default: mark, ...p }: Persona): Persona[] => {
        const steps: Step[] = []
        if (mark === undefined)
          steps.push(
            run(
              "insert or ignore into persona_default(id, persona) select 1, ? where not exists (select 1 from persona)",
              p.id,
            ),
          )
        steps.push(...putNamedSteps("persona", p.id, p.name, JSON.stringify(p.text), p))
        if (mark === true) steps.push(run("insert or replace into persona_default(id, persona) values(1, ?)", p.id))
        else if (mark === false) steps.push(run("delete from persona_default where id = 1 and persona = ?", p.id))
        const list = batch(db, [...steps, rows(personaListMarkedSql)]).at(-1)
        return objects(list).map(markedPersonaRow)
      },
      del: (id: string) => removeAsset("persona", id, personaDelRelated(id)),
      delAndList: (id: string): Persona[] =>
        objects(
          batch(db, [...removeAssetSteps("persona", id, personaDelRelated(id)), rows(personaListMarkedSql)]).at(-1),
        ).map(markedPersonaRow),
      fallback: (): PersonaId | null => {
        const row = db.query<{ persona: string }, []>("select persona from persona_default where id = 1").get()
        return row ? PersonaId.make(row.persona, { disableChecks: true }) : null
      },
      mark: (id: string | null) => {
        if (id === null) q("delete from persona_default").run()
        else q("insert or replace into persona_default (id, persona) values (1, ?)").run(id)
      },
    },
    hats: {
      list: named<Hat>(db, "hat", HatId).list,
      get: (id: string): Hat | undefined => {
        const r = q("select id, name, json from hat where id = ?").get(id) as Row | null
        return r ? hatRow(r) : undefined
      },
      put: (hat: Hat) => {
        const { id, name, ...body } = hat
        putNamed("hat", id, name, JSON.stringify(body), hat)
      },
      putAndList: (hat: Hat): Hat[] => {
        const { id, name, ...body } = hat
        const list = batch(db, [...putNamedSteps("hat", id, name, JSON.stringify(body), hat), rows(hatListSql)]).at(-1)
        return objects(list).map(hatRow)
      },
      del: (id: string) => removeAsset("hat", id),
    },
    packs: {
      edit: <T>(ids: string[], names: boolean, build: Parameters<typeof editPacks<T>>[3]) =>
        editPacks(db, ids, names, build),
      list: named<Layer>(db, "pack", PackId).list,
      listMarked: (): (Layer & { default?: true })[] => (q(packListMarkedSql).all() as Row[]).map(markedPackRow),
      get: (id: string): Layer | undefined => {
        const r = q("select id,name,json from pack where id=?").get(id) as Row | null
        return r ? packRow(r) : undefined
      },
      put: (pack: Layer, mark?: unknown) => {
        const { id } = pack
        const steps = packSteps(pack)
        if (mark === true) steps.push(run("insert or replace into pack_default(id,pack) values(1,?)", id))
        if (mark === false) steps.push(run("delete from pack_default where pack=?", id))
        batch(db, steps)
      },
      putAndList: (pack: Layer, mark?: unknown): (Layer & { default?: true })[] => {
        const { id } = pack
        const steps = packSteps(pack)
        if (mark === true) steps.push(run("insert or replace into pack_default(id,pack) values(1,?)", id))
        if (mark === false) steps.push(run("delete from pack_default where pack=?", id))
        const list = batch(db, [...steps, rows(packListMarkedSql)]).at(-1)
        return objects(list).map(markedPackRow)
      },
      del: (id: string) => removeAsset("pack", id, packDelRelated(id)),
      delAndList: (id: string): (Layer & { default?: true })[] => {
        const list = batch(db, [...removeAssetSteps("pack", id, packDelRelated(id)), rows(packListMarkedSql)]).at(-1)
        return objects(list).map(markedPackRow)
      },
      /** The pack marked the install's default, or none. */
      default: (): PackId | null => {
        const row = db.query<{ pack: string }, []>("select pack from pack_default where id = 1").get()
        return row ? PackId.make(row.pack, { disableChecks: true }) : null
      },
      /** Marked (`id`), or cleared (null). */
      mark: (id: string | null) => {
        if (id === null) q("delete from pack_default").run()
        else q("insert or replace into pack_default (id, pack) values (1, ?)").run(id)
      },
    },
  }
}
