// Authoring schema upgrades for working rows and immutable checkpoint revisions.
import type { Database } from "bun:sqlite"
import { nameOk } from "@effect-tavern/runtime/src/names.ts"
import { staticLore, type Card, type LoreEntry } from "@effect-tavern/runtime/src/card.ts"
import { isConstrainedFiction, type Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import type { PackEntry } from "@effect-tavern/runtime/src/layer.ts"
import { facets } from "@effect-tavern/runtime/src/assembly.ts"
import { checkpointObject } from "./checkpoint.ts"
import { anchorSteps, historicalCheckpoint } from "./sqlite-checkpoints.ts"
import { gcSteps, unreachableBeforeNotes } from "./sqlite-queries.ts"

export type LegacyFragment = Fragment & { mode?: string }
type Kind = "card" | "pack" | "local" | "persona"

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

type LegacyCard = Omit<Card, "persona"> & { persona?: string; pov?: string; input?: string; frame?: LegacyFragment[] }

function transformCard(row: LegacyCard) {
  const { input, frame = [], ...card } = row
  if (input === "note" && !card.pov) card.pov = "none"
  const entries: LoreEntry[] = []
  for (const f of frame) {
    if (!f.text?.trim() || f.mode === "mute") continue
    if (f.id === "pov" || isConstrainedFiction(f)) {
      const { mode: _, ...fiction } = f
      card.fiction = appendPrompts(card.fiction ?? [], [fiction])
    } else if (f.id === "persona") {
      if (f.enabled !== false) card.persona = f.text
    } else entries.push(...prompt(f))
  }
  const lore = (card.lore ?? []).map((e) => {
    if (!e.layers || !staticLore(e)) return e
    const { layers, unlock: _, offer: __, ...rest } = e
    return { ...rest, text: layers[0] }
  })
  return { ...card, lore: appendPrompts(lore, entries) }
}

/** Working rows and their pinned revisions go through the same conversion independently. */
function migrateAssets(db: Database, convert: (kind: Kind, raw: Record<string, unknown>) => unknown, version: 12 | 13) {
  for (const kind of ["card", "pack", "local"] as const) {
    const key = kind === "local" ? "card" : "id"
    for (const row of db
      .query<{ id: string; json: string; facets?: string | null }, []>(
        `select ${key} as id,json${kind === "card" ? ",facets" : ""} from ${kind}`,
      )
      .all()) {
      const raw = JSON.parse(row.json)
      const value = convert(kind, raw)
      if (kind === "card") {
        const legacy = value as LegacyCard
        const card = value as Card
        db.query("update card set json=?, facets=? where id=?").run(
          JSON.stringify(value),
          row.facets ? JSON.stringify(version === 12 ? facets(card, [legacy.persona ?? ""]) : facets(card)) : null,
          row.id,
        )
      } else db.query(`update ${kind} set json=? where ${key}=?`).run(JSON.stringify(value), row.id)
    }
  }
  if (version === 13) {
    for (const row of db.query<{ id: string; name: string }, []>("select id,name from persona").all())
      if (!nameOk(row.name)) db.query("update persona set name='' where id=?").run(row.id)
  }
  const anchors = db
    .query<{ kind: Kind; entity_id: string; body: string; origin_edited: number; updated_at: number | null }, [number]>(
      "select c.*,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind in ('card','pack','local') or (c.kind='persona' and ?=13)",
    )
    .all(version)
  for (const a of anchors) {
    const raw = JSON.parse(a.body)
    const value = convert(a.kind, raw)
    const obj = checkpointObject(historicalCheckpoint(a.kind, value as Record<string, unknown>))
    for (const step of anchorSteps(a.kind, a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps(64, unreachableBeforeNotes)) db.exec(step.sql)
}

export function migrateUnifiedEntries(db: Database) {
  migrateAssets(db, (kind, raw) => (kind === "card" ? transformCard(raw as LegacyCard) : transformLayer(raw)), 12)
}

export function migrateStructuredPersona(db: Database) {
  migrateAssets(
    db,
    (kind, raw) => {
      if (kind === "persona") return { ...raw, name: nameOk(raw.name as string) ? raw.name : "" }
      const { names, ...row } = raw
      const { user, ...otherNames } = (names ?? {}) as Record<string, string>
      if (Object.keys(otherNames).length) row.names = otherNames
      if (kind === "card") {
        const text = typeof row.persona === "string" ? row.persona.trim() : ""
        const name = typeof user === "string" && nameOk(user) ? user.trim() : ""
        if (text || name) row.persona = { ...(name && { name }), ...(text && { text }) }
        else delete row.persona
      }
      return row
    },
    13,
  )
}
