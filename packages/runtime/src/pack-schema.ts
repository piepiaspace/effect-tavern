// Pack & shelf Local schemas and validation rules (split out of layer.ts for modularity).
import { Schema } from "effect"
import { Format, Snippet } from "./fragment.ts"
import { CardId, PackId, StoredPackId } from "./ids.ts"
import {
  AssetValidationError,
  checkAssetIds,
  checkContextPolicies,
  entryFields,
  fixedPosition,
  judgeMisplaced,
} from "./lore.ts"
import { INVALID_NAME, isManagedName, nameOk, Names } from "./names.ts"
import { packTheaterProblem } from "./pack-theater.ts"
import { PALETTE_LIMIT, PALETTE_TAGS } from "./palette.ts"
import { Entry as LexiconEntry, PolishConfig } from "./polish.ts"
import { Theater } from "./theater.ts"

const paletteTag = Schema.Literals(PALETTE_TAGS)
export type PaletteTag = typeof paletteTag.Type

export const PackEntry = Schema.Struct({ ...entryFields, text: Schema.String, tag: Schema.optionalKey(paletteTag) })
export type PackEntry = typeof PackEntry.Type

export const Layer = Schema.Struct({
  id: PackId,
  name: Schema.String,
  theaters: Schema.optionalKey(Schema.Array(Theater)),
  entries: Schema.optionalKey(Schema.Array(PackEntry)), // indexed as `<row>/<entry>`: one layer, no Cond
  lexicon: Schema.optionalKey(Schema.Array(LexiconEntry)),
  polish: Schema.optionalKey(PolishConfig),
  snippets: Schema.optionalKey(Schema.Array(Snippet)),
  format: Schema.optionalKey(Schema.Array(Format)),
  names: Schema.optionalKey(Names),
})
export type Layer = typeof Layer.Type

export const Local = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  card: CardId,
  tags: Schema.optionalKey(Schema.Array(Schema.String)), // the player's filing words (#133); the harness never reads, generates or translates them
})
export type Local = typeof Local.Type

export const entryProblem = (e: PackEntry): string | undefined => {
  if (!e.id.trim()) return "an entry id is empty"
  if (e.id.includes("/")) return "an entry id has no /"
  if (e.id.includes("#")) return "an entry id has no #"
  const secs = e.sections ?? []
  if (e.at === "tail" && !fixedPosition({ ...e, enabled: true }))
    return "tail requires an unsectioned, model-readable always entry"
  if (!e.text.trim() && !secs.length) return "entry text is empty"
  if (judgeMisplaced(e)) return "judge needs a model-readable on_demand entry"
  if (secs.length > 8) return `${secs.length} sections (ceiling 8)`
  const seen = new Set<string>()
  for (const s of secs) {
    if (!s.id.trim()) return "a section id is empty"
    if (s.id.includes("#")) return "a section id has no #"
    if (seen.has(s.id)) return `${s.id} is declared twice`
    seen.add(s.id)
    if (!s.text.trim()) return `section ${s.id} text is empty`
  }
  return undefined
}

export class PackPaletteError extends Schema.TaggedError<PackPaletteError>()("tavern/PackPaletteError", {
  code: Schema.Literals(["pack-palette-tag", "pack-palette-full", "pack-palette-active"]),
  index: Schema.Number,
  tag: Schema.optional(paletteTag),
}) {
  override get message() {
    const { code, index, tag } = this
    return code === "pack-palette-active" && tag !== undefined
      ? `entries[${index}]: ${tag} allows at most 1 enabled entry`
      : tag !== undefined
        ? `entries[${index}]: ${tag} allows at most ${PALETTE_LIMIT[tag]} entries`
        : `entries[${index}]: unknown palette tag`
  }
}

const isPaletteTag = Schema.is(paletteTag)
export function paletteIssues(entries: unknown): PackPaletteError[] {
  if (!Array.isArray(entries)) return []
  const counts = new Map<PaletteTag, number>()
  const active = new Set<PaletteTag>()
  const issues: PackPaletteError[] = []
  for (const [index, entry] of entries.entries()) {
    const tag: unknown = entry?.tag
    if (tag === undefined) continue
    if (!isPaletteTag(tag)) {
      issues.push(new PackPaletteError({ code: "pack-palette-tag", index }))
      continue
    }
    const count = (counts.get(tag) ?? 0) + 1
    counts.set(tag, count)
    if (count > PALETTE_LIMIT[tag]) issues.push(new PackPaletteError({ code: "pack-palette-full", index, tag }))
    if (entry?.enabled !== false) {
      if (active.has(tag)) issues.push(new PackPaletteError({ code: "pack-palette-active", index, tag }))
      else active.add(tag)
    }
  }
  return issues
}

export const packIdCollections = (row: Layer): readonly [string, readonly { id: string }[] | undefined][] => [
  ...(["entries", "lexicon", "snippets", "format", "theaters"] as const).map(
    (field): [string, readonly { id: string }[] | undefined] => [field, row[field]],
  ),
  ["polish.judges", row.polish?.judges],
]

export const nameProblem = (key: string, value: string): string | undefined =>
  isManagedName(key) ? "user is supplied by persona.name" : nameOk(value) ? undefined : INVALID_NAME

export const entryTexts = (e: PackEntry): string[] =>
  [e.title, e.summary, e.judge, e.text, ...(e.sections ?? []).flatMap((s) => [s.title, s.text])].filter(
    (text) => text !== undefined,
  )

const decodeRow = Schema.decodeUnknownSync(Layer)
const decodeStoredRow = Schema.decodeUnknownSync(Layer.mapFields((fields) => ({ ...fields, id: StoredPackId })))
export const decodeLocal = Schema.decodeUnknownSync(Local)

const readLayer = (value: unknown, decode: typeof decodeRow): Layer => {
  if (value && typeof value === "object" && "entries" in value) {
    checkContextPolicies(value.entries)
    const [paletteErr] = paletteIssues(value.entries)
    if (paletteErr) throw paletteErr
  }
  const row = decode(value)
  for (const [field, items] of packIdCollections(row)) checkAssetIds(field, items)
  for (const [index, t] of (row.theaters ?? []).entries()) {
    const detail = packTheaterProblem(t)
    if (detail) throw new AssetValidationError({ field: "theaters", index, reason: "invalid-item", detail })
  }
  return row
}

export const decodeLayer = (value: unknown): Layer => {
  const row = readLayer(value, decodeRow)
  for (const [index, entry] of (row.entries ?? []).entries()) {
    if (/[/#]/.test(entry.id) || entry.sections?.some((section) => !section.id.trim() || section.id.includes("#")))
      throw new AssetValidationError({
        field: "entries",
        index,
        reason: "invalid-item",
        detail: "invalid entry or section ID",
      })
  }
  return row
}

export const decodeStoredLayer = (value: unknown): Layer => readLayer(value, decodeStoredRow)
