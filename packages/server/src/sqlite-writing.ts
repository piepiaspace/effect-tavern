// v13 stored authoring fields on both packs and card-local rows.
import type { Database } from "bun:sqlite"
import {
  decodeLayer,
  decodeLocal,
  type Layer,
  type Local,
  type SwitchSentenceKey,
} from "@effect-tavern/runtime/src/layer.ts"
import { uniqueHatName, type Writing } from "@effect-tavern/runtime/src/fragment.ts"
import type { ProductPatch } from "@effect-tavern/runtime/src/product.ts"
import { checkpointObject } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps } from "./sqlite-queries.ts"

type OldWriting = Omit<Writing, "pov"> & { pov?: Writing["pov"] | "custom"; povText?: string }
type OldPack = Omit<Layer, "switches"> & { switches?: OldWriting }

function freeId(base: string, used: Set<string>) {
  let id = base
  for (let n = 2; used.has(id); n++) id = base + "-" + n
  used.add(id)
  return id
}

function convertPack(row: OldPack): Layer {
  const { switches: old, ...pack } = row
  const { pov, povText, ...rest } = old ?? {}
  const switches = { ...rest, ...(pov && pov !== "custom" && { pov }) }
  if (povText?.trim()) {
    if (pov && pov !== "custom") {
      const key: SwitchSentenceKey = `pov.${pov}`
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
  return decodeLayer({ ...pack, ...(Object.keys(switches).length && { switches }) })
}

export function migrateWritingStand(db: Database) {
  const packs = db.query<{ id: string; name: string; json: string }, []>("select * from pack order by id").all()
  const used = new Set(packs.map((p) => p.id))
  const existingPackIds = new Set(used)
  const packProductIds = new Set<string>()
  const names = packs.map(({ id, name }) => ({ id, name }))
  for (const row of packs) {
    const { id, name: _name, ...body } = convertPack({ ...JSON.parse(row.json), id: row.id, name: row.name })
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
    const old: OldPack & Pick<Local, "persona" | "tags" | "mounts"> = JSON.parse(row.json)
    const cardIds = new Set<string>(JSON.parse(row.products ?? "[]").map((p: ProductPatch) => p.id))
    const entries = (old.entries ?? []).filter((e) => e.text.trim() || e.sections?.length)
    const authored = (old.products ?? []).filter((p) => p.text?.trim() || p.label?.trim() || p.trigger)
    const ids = new Set([...cardIds, ...packProductIds, ...(old.products ?? []).map((p) => p.id)])
    const products = authored.map((p) =>
      cardIds.has(p.id) && p.text?.trim()
        ? {
            id: freeId("migrated-" + p.id, ids),
            text: p.text,
            ...(p.label !== undefined && { label: p.label }),
            role: "theater" as const,
            shape: { kind: "text" as const },
            on: false,
          }
        : p,
    )
    const { polish, povText, pov, ...switches } = old.switches ?? {}
    const mounts = [...new Set(old.mounts)].filter((id) => existingPackIds.has(id))
    if (
      entries.length ||
      products.length ||
      povText?.trim() ||
      polish !== undefined ||
      old.lexicon?.length ||
      old.snippets?.length ||
      old.format?.length
    ) {
      const id = freeId("migrated-" + encodeURIComponent(row.card), used)
      const name = uniqueHatName(names, (row.title || row.card) + " · 迁移补充包")
      names.push({ id, name })
      const pack = convertPack({
        id,
        name,
        ...(entries.length && { entries }),
        ...(products.length && { products }),
        ...(old.lexicon?.length && { lexicon: old.lexicon }),
        ...(old.snippets?.length && { snippets: old.snippets }),
        ...(old.format?.length && { format: old.format }),
        switches: { ...(polish !== undefined && { polish }), ...(povText?.trim() && { povText, ...(pov && { pov }) }) },
      })
      // POV templates travel in the pack. Its default POV remains inherited.
      const { switches: _assetSwitches, ...asset } = pack
      const saved = { ...asset, ...(polish !== undefined && { switches: { polish } }) }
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
        JSON.stringify(decodeLocal({ id: "local", name: row.card, card: row.card, ...fields })),
        row.card,
      )
    else db.query("delete from local where card=?").run(row.card)
  }
  db.exec("delete from checkpoint where kind='local'")
  for (const step of gcSteps()) db.exec(step.sql)
}
