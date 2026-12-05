// v14 → v16: materialize one pack choice and make each authored asset independently usable.
import { migrateWildcardPattern, POLISH_TAGS, type PolishTag } from "@effect-tavern/runtime/src/polish.ts"
import type { Database } from "bun:sqlite"
import { Schema } from "effect"
import { Product, validate } from "@effect-tavern/runtime/src/product.ts"
import { decodeLayer, PALETTE_LIMIT, type PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import { legacySentences, legacyStarter } from "./sqlite-starter.ts"
import { freeId } from "./sqlite-writing.ts"
import { facets } from "@effect-tavern/runtime/src/assembly.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps } from "./sqlite-queries.ts"

type Asset = Record<string, unknown>
type Kind = "pack" | "card"
const decodeProduct = Schema.decodeUnknownSync(Product)
const presets = new Map<string, { title: string; text: string; tag: PaletteTag }>(
  legacySentences.map(([key, title, text, tag]) => [key, { title, text, tag }]),
)

const hasRoom = (entries: readonly Asset[], tag: PaletteTag) =>
  entries.filter((e) => e.tag === tag).length < PALETTE_LIMIT[tag]

function convert(kind: Kind, raw: Asset) {
  const { switches, switchSentences, pov, povText, ...asset } = raw
  const field = kind === "card" ? "lore" : "entries"
  const entries = [...((asset[field] as Asset[] | undefined) ?? [])]
  const used = new Set(entries.map((e) => String(e.id)))
  const entry = (base: string, title: string, text: string, enabled: boolean, tag?: PaletteTag) => {
    entries.push({
      id: freeId(base, used),
      title,
      text,
      ...(tag && hasRoom(entries, tag) && { tag }),
      activation: "always",
      ...(!enabled && { enabled: false }),
    })
  }
  if (pov === "none") asset.hasPlayerCharacter = false
  if (typeof povText === "string" && povText.trim()) entry("perspective", "视角", povText, true)
  const choices = switches as Record<string, string | boolean> | undefined
  // Checkpoint JSON sorts object keys; the working row can have the same sentences in any key order.
  const sentences = (switchSentences ?? {}) as Record<string, string>
  const keys = [...new Set([...presets.keys(), ...Object.keys(sentences).sort()])]
  for (const key of keys) {
    const text = sentences[key]
    if (!text?.trim()) continue
    const [group, level] = key.split(".")
    const preset = presets.get(key)
    entry(
      key,
      preset?.title ?? "写作提示",
      text,
      String(choices?.[group]) === level,
      kind === "pack" ? preset?.tag : undefined,
    )
  }
  if (Array.isArray(asset.products))
    asset.products = asset.products.flatMap((p: Partial<Product> & { id: string }) => {
      // Bare enable bits have no authored content. Named or shaped overrides can inherit a known question.
      const known = legacyStarter.products.find((d) => d.id === p.id)
      if (!p.text?.trim() && (!known || Object.keys(p).every((k) => ["id", "on", "text"].includes(k)))) return []
      try {
        const base = p.shape && p.role && p.text?.trim() ? {} : (known ?? { role: "theater", shape: { kind: "text" } })
        const product = decodeProduct({ ...base, ...p, text: p.text?.trim() ? p.text : known?.text })
        validate(product)
        if (kind === "pack") decodeLayer({ id: "migration", name: "", products: [product] })
        return [product]
      } catch {
        if (p.text?.trim()) entry("product-backup", p.label ?? "产物", p.text, false)
        return []
      }
    })
  if (entries.length) asset[field] = entries
  for (const collection of [
    ...(kind === "card" ? ["fiction"] : []),
    field,
    "products",
    "lexicon",
    "snippets",
    "format",
  ]) {
    const list = asset[collection] as Asset[] | undefined
    if (!list) continue
    const ids = new Set(list.flatMap((item) => (typeof item.id === "string" ? [item.id] : [])))
    const seen = new Set<string>()
    asset[collection] = list.map((item, i) => {
      if (typeof item.id === "string" && item.id.trim() && !seen.has(item.id)) {
        seen.add(item.id)
        return item
      }
      return { ...item, id: freeId(collection + "-" + (i + 1), ids) }
    })
  }
  return asset
}

export function migratePackSelection(db: Database) {
  db.exec(`alter table story add column pack text;
    update local set json=json_set(json,'$.pack',(
      select p.id from json_each(local.json,'$.mounts') m join pack p on p.id=m.value order by m.key desc limit 1
    )) where json_array_length(json,'$.mounts') > 0;
    update local set json=json_remove(json,'$.mounts','$.switches','$.products');
    update story set pack=case when exists(select 1 from local where card=story.card and json_type(json,'$.pack') is not null)
      then (select json_extract(json,'$.pack') from local where card=story.card)
      else (select pack from pack_default where id=1) end;
    update local set json=json_remove(json,'$.pack') where card in (select id from card where json_extract(origin,'$.via')='builtin');
    delete from local where not exists(select 1 from json_each(local.json) where key not in ('id','name','card'));`)
  for (const kind of ["card", "pack"] as const) {
    for (const row of db.query<{ id: string; json: string }, []>(`select id,json from ${kind}`).all()) {
      const asset = convert(kind, JSON.parse(row.json))
      if (kind === "card" && Array.isArray(asset.fiction) && Array.isArray(asset.lore) && asset.rules)
        db.query("update card set facets=? where id=?").run(JSON.stringify(facets(asset as unknown as Card)), row.id)
      db.query(`update ${kind} set json=? where id=?`).run(JSON.stringify(asset), row.id)
    }
  }
  const anchors = db
    .query<{ kind: Kind; entity_id: string; body: string; updated_at: number | null; origin_edited: number }, []>(
      "select c.*,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind in ('card','pack')",
    )
    .all()
  for (const a of anchors) {
    const value = convert(a.kind, JSON.parse(a.body))
    const obj = checkpointObject(checkpointValue(a.kind, value))
    for (const step of anchorSteps(a.kind, a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps()) db.exec(step.sql)
}

// Only the v15 preview shipped the stock entries without their display labels.
export function migrateStarterTags(db: Database) {
  const working = db.query<{ json: string }, []>("select json from pack where id='starter'").get()
  if (!working) return
  const tagStock = (json: string) => {
    const pack = JSON.parse(json) as { entries?: Asset[] }
    const entries = pack.entries ?? []
    let changed = false
    for (const entry of entries) {
      const stock = presets.get(String(entry.id))
      if (
        stock &&
        entry.tag === undefined &&
        entry.title === stock.title &&
        entry.text === stock.text &&
        entry.activation === "always" &&
        hasRoom(entries, stock.tag)
      ) {
        entry.tag = stock.tag
        changed = true
      }
    }
    return changed ? pack : undefined
  }
  const pack = tagStock(working.json)
  if (pack) db.query("update pack set json=? where id='starter'").run(JSON.stringify(pack))
  const pin = db
    .query<{ body: string; updated_at: number | null; origin_edited: number }, []>(
      "select b.body,c.updated_at,c.origin_edited from checkpoint c join blob b on b.hash=c.hash where c.kind='pack' and c.entity_id='starter'",
    )
    .get()
  const anchor = pin && tagStock(pin.body)
  if (pin && anchor) {
    for (const step of anchorSteps("pack", "starter", checkpointObject(anchor), !!pin.origin_edited, pin.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
    for (const step of gcSteps()) db.exec(step.sql)
  }
}

const VALID_POLISH_TAGS = new Set<string>(POLISH_TAGS)
const inferPolishTag = (e: { tag?: unknown; hint?: unknown; max?: unknown }): PolishTag => {
  if (typeof e.tag === "string" && VALID_POLISH_TAGS.has(e.tag)) return e.tag as PolishTag
  const hint = typeof e.hint === "string" ? e.hint : ""
  if ((typeof e.max === "number" && e.max > 0) || /过多|过密|频次/.test(hint)) return "density"
  if (/填充|注水|察觉/.test(hint)) return "filler"
  if (/画风|出戏|违和|时代|口吻/.test(hint)) return "tone"
  return "cliche"
}

const STOCK_LEX_LABELS = new Map<string, string>([
  ["lex-1", "指节发白"],
  ["lex-2", "喉结滚动"],
  ["lex-3", "嘴角勾笑"],
  ["lex-4", "眼底闪过"],
  ["lex-5", "不易察觉"],
  ["lex-6", "深吸一口气"],
  ["lex-7", "绷紧的弦"],
  ["lex-8", "石子落湖"],
  ["lex-9", "空气凝固"],
  ["lex-10", "漏了一拍"],
  ["lex-11", "仿佛静止"],
  ["lex-12", "不是而是"],
  ["lex-13", "破折号"],
  ["lex-14", "比喻连词"],
  ["lex-15", "修饰副词"],
  ["lex-16", "程度副词"],
])

const rewriteLexicon = (json: string): Record<string, unknown> | undefined => {
  const obj = JSON.parse(json) as { lexicon?: Record<string, unknown>[] }
  if (!Array.isArray(obj.lexicon) || !obj.lexicon.length) return undefined
  let changed = false
  const next = obj.lexicon.map((raw) => {
    if (!raw || typeof raw !== "object") return raw
    const hasHint = "hint" in raw
    const validTag = typeof raw["tag"] === "string" && VALID_POLISH_TAGS.has(raw["tag"])
    if (!hasHint && validTag) return raw
    changed = true
    const { hint: _, ...rest } = raw
    const rawPattern = typeof raw["pattern"] === "string" ? raw["pattern"] : undefined
    const stockLabel =
      raw["label"] === undefined && typeof raw["id"] === "string" ? STOCK_LEX_LABELS.get(raw["id"]) : undefined
    return {
      ...rest,
      ...(stockLabel ? { label: stockLabel } : {}),
      ...(rawPattern !== undefined ? { pattern: migrateWildcardPattern(rawPattern) } : {}),
      tag: inferPolishTag(raw),
    }
  })
  return changed ? { ...obj, lexicon: next } : undefined
}

/** v22: collapse free-text `lexicon[].hint` into the closed `PolishTag` enum on packs, cards, and their checkpoints. */
export function migratePolishTags(db: Database) {
  let touchedCheckpoint = false
  for (const table of ["pack", "card"] as const) {
    for (const row of db.query<{ id: string; json: string }, []>(`select id,json from ${table}`).all()) {
      const next = rewriteLexicon(row.json)
      if (next) db.query(`update ${table} set json=? where id=?`).run(JSON.stringify(next), row.id)
    }
    const pins = db
      .query<{ entity_id: string; body: string; updated_at: number | null; origin_edited: number }, [string]>(
        "select c.entity_id,b.body,c.updated_at,c.origin_edited from checkpoint c join blob b on b.hash=c.hash where c.kind=?",
      )
      .all(table)
    for (const pin of pins) {
      const next = rewriteLexicon(pin.body)
      if (!next) continue
      touchedCheckpoint = true
      for (const step of anchorSteps(table, pin.entity_id, checkpointObject(next), !!pin.origin_edited, pin.updated_at))
        db.query(step.sql).run(...(step.params ?? []))
    }
  }
  if (touchedCheckpoint) for (const step of gcSteps()) db.exec(step.sql)
}

// v16 → v17: at most one enabled entry per palette tag in a pack (keep the first enabled entry per tag).
export function migrateExclusivePalette(db: Database) {
  const dedupe = (json: string) => {
    const pack = JSON.parse(json) as { entries?: Asset[] }
    if (!Array.isArray(pack.entries)) return undefined
    const active = new Set<string>()
    let changed = false
    for (const entry of pack.entries) {
      if (typeof entry.tag !== "string" || entry.enabled === false) continue
      if (active.has(entry.tag)) {
        entry.enabled = false
        changed = true
      } else {
        active.add(entry.tag)
      }
    }
    return changed ? pack : undefined
  }
  for (const row of db.query<{ id: string; json: string }, []>("select id,json from pack").all()) {
    const fixed = dedupe(row.json)
    if (fixed) db.query("update pack set json=? where id=?").run(JSON.stringify(fixed), row.id)
  }
  const anchors = db
    .query<{ entity_id: string; body: string; updated_at: number | null; origin_edited: number }, []>(
      "select c.entity_id,b.body,c.updated_at,c.origin_edited from checkpoint c join blob b on b.hash=c.hash where c.kind='pack'",
    )
    .all()
  let touched = false
  for (const a of anchors) {
    const fixed = dedupe(a.body)
    if (!fixed) continue
    touched = true
    for (const step of anchorSteps("pack", a.entity_id, checkpointObject(fixed), !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  if (touched) for (const step of gcSteps()) db.exec(step.sql)
}
