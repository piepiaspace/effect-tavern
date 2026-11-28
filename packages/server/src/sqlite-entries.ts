// v11 → v12. Only this upgrade reads the removed authoring shapes.
import type { Database } from "bun:sqlite"
import { type Card, type LoreEntry } from "@effect-tavern/runtime/src/card.ts"
import type { Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import type { PackEntry } from "@effect-tavern/runtime/src/layer.ts"
import { facets } from "@effect-tavern/runtime/src/session.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps } from "./sqlite-queries.ts"

export type LegacyFragment = Fragment & { mode?: string }
type Kind = "card" | "pack" | "local"

function appendPrompts<T extends { id: string }>(entries: readonly T[], added: readonly T[]): T[] {
  const used = new Set(entries.map((e) => e.id))
  return [
    ...entries,
    ...added.map((entry) => {
      let id = entry.id
      for (let n = 2; used.has(id); n++) id = entry.id + "-" + n
      used.add(id)
      return id === entry.id ? entry : { ...entry, id }
    }),
  ]
}

function prompt(f: LegacyFragment): PackEntry[] {
  if (!f.text?.trim() || f.mode === "mute") return []
  return [
    {
      id: f.id,
      text: f.text,
      ...(f.label?.trim() && { title: f.label.trim() }),
      ...(f.enabled === false && { enabled: false }),
      ...(f.at === "tail" && { at: "tail" }),
      activation: "always",
      access: { model: true, player: false },
      residency: "window",
    },
  ]
}

function transformLayer(row: { fragments?: LegacyFragment[]; entries?: PackEntry[] }) {
  const { fragments, ...rest } = row
  if (!fragments) return rest
  const entries = appendPrompts(rest.entries ?? [], fragments.flatMap(prompt))
  return entries.length ? { ...rest, entries } : rest
}

function transformCard(row: Card & { input?: string; frame?: LegacyFragment[] }) {
  const { input, frame = [], ...card } = row
  if (input === "note" && !card.pov) card.pov = "none"
  const entries: LoreEntry[] = []
  for (const f of frame) {
    if (!f.text?.trim()) continue
    if (f.id === "persona") {
      if (f.enabled !== false) card.persona = f.text
    } else if (f.id === "pov") {
      const { mode: _, ...fiction } = f
      card.fiction = appendPrompts(card.fiction ?? [], [fiction])
    } else entries.push(...prompt(f))
  }
  const lore = (card.lore ?? []).map((e) => {
    if (
      e.layers?.length !== 1 ||
      !e.unlock ||
      !("all" in e.unlock) ||
      e.unlock.all.length ||
      !e.offer ||
      !("any" in e.offer) ||
      e.offer.any.length
    )
      return e
    const { layers, unlock: _, offer: __, ...rest } = e
    return { ...rest, text: layers[0] }
  })
  return { ...card, lore: appendPrompts(lore, entries) }
}

export function migrateUnifiedEntries(db: Database) {
  for (const kind of ["card", "pack", "local"] as const) {
    const key = kind === "local" ? "card" : "id"
    for (const row of db
      .query<{ id: string; json: string; facets?: string | null }, []>(
        `select ${key} as id,json${kind === "card" ? ",facets" : ""} from ${kind}`,
      )
      .all()) {
      const raw = JSON.parse(row.json)
      if (kind === "card") {
        const card = transformCard(raw)
        db.query("update card set json=?, facets=? where id=?").run(
          JSON.stringify(card),
          row.facets ? JSON.stringify(facets(card)) : null,
          row.id,
        )
      } else db.query(`update ${kind} set json=? where ${key}=?`).run(JSON.stringify(transformLayer(raw)), row.id)
    }
  }
  const anchors = db
    .query<{ kind: Kind; entity_id: string; body: string; origin_edited: number; updated_at: number | null }, []>(
      "select c.*,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind in ('card','pack','local')",
    )
    .all()
  for (const a of anchors) {
    const raw = JSON.parse(a.body)
    const value = a.kind === "card" ? transformCard(raw) : transformLayer(raw)
    const obj = checkpointObject(checkpointValue(a.kind, value))
    for (const step of anchorSteps(a.kind, a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps()) db.exec(step.sql)
}
