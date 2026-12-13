import { PackId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
// v13 stored authoring fields on both packs and card-local rows.
import type { Database } from "bun:sqlite"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import { checkpointObject } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps, unreachableBeforeNotes } from "./sqlite-queries.ts"

/** A product row as libraries before v24 stored it (the runtime's `Product` then): read by the migrations only. */
export type LegacyProduct = {
  id: string
  label?: string
  text?: string
  shape?: unknown
  role?: "world" | "chronicle" | "theater"
  initial?: unknown
  fold?: unknown
  when?: unknown
  on?: boolean
  trigger?: "demand" | "turn"
  feed?: boolean
  recall?: unknown
  surface?: "theater" | "composer"
  judge?: string
}
type OldWriting = {
  pov?: string
  povText?: string
  echo?: boolean
  polish?: boolean
  agency?: string
  verbosity?: string
}
export type OldPack = Omit<Layer, "products" | "lexicon" | "snippets" | "format"> & {
  products?: readonly LegacyProduct[]
  switches?: OldWriting
  switchSentences?: Record<string, string>
  lexicon?: readonly { pattern: string }[]
  snippets?: readonly { name: string }[]
  format?: readonly { label: string }[]
}
export function freeId(base: string, used: Set<string>) {
  let id = base
  for (let n = 2; used.has(id); n++) id = base + "-" + n
  used.add(id)
  return id
}

function convertPack(row: OldPack): OldPack {
  const { switches: old, ...pack } = row
  const { pov, povText, ...rest } = old ?? {}
  const switches = { ...rest, ...(pov && pov !== "custom" && { pov }) }
  if (povText?.trim()) {
    if (pov && pov !== "custom") {
      const key = `pov.${pov}`
      pack.switchSentences = { ...pack.switchSentences, [key]: povText }
    } else {
      const id = freeId("custom-pov", new Set(pack.entries?.map((e) => e.id)))
      pack.entries = [
        ...(pack.entries ?? []),
        {
          id,
          title: "自定义视角（迁移备份）",
          text: povText.trim(),
          enabled: false,
          activation: "always",
          access: { model: true, player: false },
          residency: "window",
        },
      ]
    }
  }
  return { ...pack, ...(Object.keys(switches).length && { switches }) }
}

export function migrateLocalAssembly(db: Database) {
  const packs = db.query<{ id: string; name: string; json: string }, []>("select * from pack order by id").all()
  const used = new Set(packs.map((p) => p.id))
  const packProductIds = new Set<string>()
  const defaultId = db.query<{ pack: string }, []>("select pack from pack_default where id=1").get()?.pack
  let defaultPack: OldPack | undefined
  const names = packs.map(({ id, name }) => ({ id, name }))
  for (const row of packs) {
    const pack = convertPack({ ...JSON.parse(row.json), id: row.id, name: row.name })
    if (pack.id === defaultId) defaultPack = pack
    const { id, name: _name, ...body } = pack
    for (const product of body.products ?? []) packProductIds.add(product.id)
    db.query("update pack set json=? where id=?").run(JSON.stringify(body), id)
  }
  const anchors = db
    .query<{ entity_id: string; body: string; updated_at: number | null; origin_edited: number }, []>(
      "select c.*,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind='pack'",
    )
    .all()
  for (const a of anchors) {
    const obj = checkpointObject(convertPack(JSON.parse(a.body)))
    for (const step of anchorSteps("pack", a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const row of db
    .query<{ card: string; json: string; title: string | null; products: string | null }, []>(
      "select l.card,l.json,c.title,json_extract(c.json,'$.products') as products from local l left join card c on c.id=l.card order by l.card",
    )
    .all()) {
    const old: OldPack & Pick<Local, "persona" | "tags"> & { mounts?: string[] } = JSON.parse(row.json)
    const declarations: LegacyProduct[] = JSON.parse(row.products ?? "[]")
    const entries = (old.entries ?? []).filter((e) => e.text.trim() || e.sections?.length)
    const authored = (old.products ?? []).filter((p) => p.text?.trim() || p.label?.trim() || p.trigger)
    // The next migration distinguishes an explicit list whose last surviving pack is gone from an absent choice.
    const mounts = [...new Set(old.mounts)]
    const base = defaultPack && !mounts.includes(defaultPack.id) ? defaultPack : undefined
    const authoredIds = new Set(authored.map((p) => p.id))
    const overlapping = declarations.filter((p) => authoredIds.has(p.id))
    const cardIds = new Set(
      overlapping
        .filter(
          (p) =>
            (p.text !== undefined && p.role && p.shape) ||
            ((base?.products ?? (base as { theaters?: LegacyProduct[] } | undefined)?.theaters)?.some(
              (d) => d.id === p.id && d.text !== undefined,
            ) ??
              false),
        )
        .map((p) => p.id),
    )
    const ids = new Set([...declarations.map((p) => p.id), ...packProductIds, ...(old.products ?? []).map((p) => p.id)])
    const products: LegacyProduct[] = []
    for (const p of authored) {
      if (!cardIds.has(p.id)) products.push(p)
      else if (p.text?.trim()) {
        products.push({
          id: ProductId.make(freeId("migrated-" + p.id, ids)),
          text: p.text,
          ...(p.label !== undefined && { label: p.label }),
          ...(p.trigger && { trigger: p.trigger }),
          role: "theater",
          shape: { kind: "text" },
          on: false,
        })
      }
    }
    const { polish, povText, pov, ...switches } = old.switches ?? {}
    const asset = {
      ...(entries.length && { entries }),
      ...(products.length && { products }),
      ...(old.lexicon?.length && { lexicon: old.lexicon }),
      ...(old.snippets?.length && { snippets: old.snippets }),
      ...(old.format?.length && { format: old.format }),
      ...((polish !== undefined || povText?.trim()) && {
        switches: { ...(polish !== undefined && { polish }), ...(povText?.trim() && { povText, ...(pov && { pov }) }) },
      }),
    }
    if (Object.keys(asset).length) {
      const id = freeId("migrated-" + encodeURIComponent(row.card), used)
      const name = uniqueAssetName(names, (row.title || row.card) + " · 迁移补充包")
      names.push({ id, name })
      // POV templates travel in the pack. Its default POV remains inherited.
      const { switches: _defaults, ...pack } = convertPack({
        ...asset,
        id: PackId.make(id, { disableChecks: true }),
        name,
      })
      const saved = { ...pack, ...(polish !== undefined && { switches: { polish } }) }
      const { id: _, name: _n, ...body } = saved
      db.query("insert into pack(id,name,json) values(?,?,?)").run(id, name, JSON.stringify(body))
      for (const step of anchorSteps("pack", id, checkpointObject(saved)))
        db.query(step.sql).run(...(step.params ?? []))
      mounts.push(id)
    }
    const choice = { ...switches, ...(pov && pov !== "custom" && { pov }) }
    const toggles = new Map<string, boolean>()
    for (const p of old.products ?? []) if (p.on !== undefined) toggles.set(p.id, p.on)
    const refs = [...toggles].map(([id, on]) => ({ id, on }))
    const { user: _user, ...bindings } = old.names ?? {}
    const fields = {
      ...(old.persona !== undefined && { persona: old.persona }),
      ...(old.tags?.length && { tags: old.tags }),
      ...(mounts.length && { mounts }),
      ...(refs.length && { products: refs }),
      ...(Object.keys(choice).length && { switches: choice }),
      ...(Object.keys(bindings).length && { names: bindings }),
    }
    if (Object.keys(fields).length)
      db.query("update local set json=? where card=?").run(
        JSON.stringify({ id: "local", name: row.card, card: row.card, ...fields }),
        row.card,
      )
    else db.query("delete from local where card=?").run(row.card)
  }
  db.exec("delete from checkpoint where kind='local'")
  for (const step of gcSteps(64, unreachableBeforeNotes)) db.exec(step.sql)
}
