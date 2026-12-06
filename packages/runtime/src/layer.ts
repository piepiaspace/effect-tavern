import { PALETTE_TAGS, PALETTE_LIMIT } from "./palette.ts"
export { PALETTE_TAGS, PALETTE_LIMIT } from "./palette.ts"
import { CardId, PackId, PersonaId, StoredPackId, entryResourceId } from "./ids.ts"
// Resolve the card and its single selected writing pack.
import {
  entryFields,
  fixedPosition,
  checkContextPolicies,
  checkAssetIds,
  AssetValidationError,
  judgeMisplaced,
} from "./lore.ts"
import { Schema } from "effect"
import { hasCardPersona, normalizeLore, readoutTexts, type CardPersona, type Card } from "./card.ts"
import { Format, Fragment, Snippet, head, standingAt, type Slotted } from "./fragment.ts"
import type { State } from "./cond.ts"
import { expand, nameOk, Names, unfilled } from "./names.ts"
import { Entry as LexiconEntry, PolishConfig } from "./polish.ts"
import { Product, validate, type Catalog } from "./product.ts"
import type { OmittedItem, SourceRef } from "./trace.ts"
const paletteTag = Schema.Literals(PALETTE_TAGS)
export type PaletteTag = typeof paletteTag.Type
export const PackEntry = Schema.Struct({ ...entryFields, text: Schema.String, tag: Schema.optionalKey(paletteTag) })
export type PackEntry = typeof PackEntry.Type
export const Layer = Schema.Struct({
  id: PackId,
  name: Schema.String,
  products: Schema.optionalKey(Schema.Array(Product)),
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
  pack: Schema.optionalKey(Schema.NullOr(PackId)),
  names: Schema.optionalKey(Names),
  persona: Schema.optionalKey(Schema.NullOr(PersonaId)),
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
  ...(["entries", "lexicon", "snippets", "format", "products"] as const).map(
    (field): [string, readonly { id: string }[] | undefined] => [field, row[field]],
  ),
  ["polish.judges", row.polish?.judges],
]

export const packProductProblem = (p: Product): string | undefined => {
  if (
    p.role === "world" ||
    (p.shape.kind !== "text" && p.shape.kind !== "list") ||
    p.when ||
    p.recall !== undefined ||
    p.initial !== undefined ||
    (p.fold !== undefined && p.fold !== "latest" && p.fold !== "append")
  )
    return "unsupported writing pack product (must be chronicle/theater, text/list shape, no when/recall/initial)"
  try {
    validate(p)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export const nameProblem = (key: string, value: string): string | undefined =>
  key === "user" ? "user is supplied by persona.name" : nameOk(value) ? undefined : "a name is one line with no {{"

export const entryTexts = (e: PackEntry): string[] => [
  ...(e.title !== undefined ? [e.title] : []),
  ...(e.summary !== undefined ? [e.summary] : []),
  ...(e.judge !== undefined ? [e.judge] : []),
  e.text,
  ...(e.sections ?? []).flatMap((s) => [...(s.title !== undefined ? [s.title] : []), s.text]),
]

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
  for (const [index, p] of (row.products ?? []).entries()) {
    const detail = packProductProblem(p)
    if (detail) throw new AssetValidationError({ field: "products", index, reason: "invalid-item", detail })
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

// ───────── resolve ─────────
export interface Rows {
  pack?: Layer | undefined
  local?: Local | undefined
  // An inherited library persona yields as a whole to the card.
  persona?: { id?: string; name: string; text: string; yields?: boolean } | null | undefined
}
export type From = string // "card" | "local" | "harness" | a pack's id
export type Item<T> = T & { from: From; persona?: CardPersona }
type ResolvedProduct = Item<Product> & {
  rawText?: string // original wording when name expansion changed the text
}
export interface Resolved {
  standing: Slotted[] // fixed entry bodies shared by every stage
  frame: Item<Fragment>[] // effective persona
  tail: Item<Fragment>[]
  products: ResolvedProduct[]
  entries: Item<PackEntry>[] // the lookup index's player-layer entries
  lexicon: Item<LexiconEntry>[]
  polish?: PolishConfig | undefined
  snippets: Item<Snippet>[]
  format: Item<Format>[]
  names: Names
  holes: string[] // the holes nothing fills yet, in order of first appearance
  dropped: { from: From; kind: "name" | "entry"; id: string; why: string }[]
}

/** Independent checks see the same effective persona and card-owned standing text as the narrator. */
export const checkBackground = (layer: Resolved, state: State = {}): Slotted[] => [
  ...head(
    layer.frame.filter((f) => f.persona),
    { state },
  ),
  ...standingAt(
    layer.standing.filter((m) => m.source?.kind === "card"),
    state,
  ),
]

export interface ResolvedTrace {
  resolved: Resolved
  omitted: OmittedItem[]
  sources: {
    frame: readonly SourceRef[]
    tail: readonly SourceRef[]
    entries: Readonly<Record<string, SourceRef>>
  }
}

/** The one place a layer is merged, with full source & omission traces for Prompt Tree. */
export const resolveWithTrace = (
  card: Card,
  rows: Rows,
  meta: { cardId?: CardId; personaId?: string } = {},
): ResolvedTrace => {
  const dropped: Resolved["dropped"] = []
  const omitted: OmittedItem[] = []
  const pack = rows.pack
  const cardId = meta.cardId ?? card.id
  const personaId = rows.persona?.id ?? meta.personaId
  const sourceOf = (kind: SourceRef["kind"], from: From, path: string, extra: Partial<SourceRef> = {}): SourceRef => {
    return {
      kind,
      from,
      ...(path && { path }),
      ...(kind === "pack" && { packId: from, packName: pack?.name }),
      ...(kind === "card" && { cardId }),
      ...extra,
    }
  }
  // ───────── names ─────────
  const worn = rows.persona
  const useCard = (!worn || worn.yields) && hasCardPersona(card)
  const persona = card.hasPlayerCharacter === false || worn === null ? undefined : useCard ? card.persona : worn
  const personaFrom = useCard ? "card" : "local"
  const pairs: [string, string][] = []
  const rejectName = (kind: SourceRef["kind"], from: From, key: string, raw: string, why: string, path: string) => {
    const source = sourceOf(kind, from, path, { label: key, rawText: raw })
    dropped.push({ from, kind: "name", id: key, why })
    omitted.push({
      category: "name",
      id: key,
      reason: "invalid",
      detail: why,
      preview: raw,
      source,
    })
  }
  const bindNames = (kind: SourceRef["kind"], from: From, declared?: Names) => {
    for (const [key, raw] of Object.entries(declared ?? {})) {
      const why = nameProblem(key, raw)
      if (!why) pairs.push([key, raw])
      else rejectName(kind, from, key, raw, why, `names.${key}`)
    }
  }
  bindNames("card", "card", card.names)
  if (pack) bindNames("pack", pack.id, pack.names)
  bindNames("local", "local", rows.local?.names)
  const rawName = persona?.name
  if (rawName?.trim()) {
    if (nameOk(rawName)) pairs.push(["user", rawName.trim()])
    else
      rejectName(
        useCard ? "card" : "persona",
        personaFrom,
        "user",
        rawName,
        "a name is one line with no {{",
        "persona.name",
      )
  }
  const names: Names = Object.fromEntries(pairs)

  const frameEntries: { item: Item<Fragment>; source: SourceRef }[] = []
  const profile = persona?.text ?? ""
  if (names.user || profile.trim()) {
    frameEntries.push({
      item: {
        id: "persona",
        label: "persona",
        from: personaFrom,
        persona: { ...(names.user && { name: rawName }), text: expand(profile, names).trim() },
      },
      source: sourceOf(useCard ? "card" : "persona", personaFrom, "persona.text", {
        rawText: profile,
        ...(useCard ? {} : { personaId, personaName: rawName }),
      }),
    })
  }
  const cardIds = new Set(card.products?.map((p) => p.id))
  const raw = [
    ...(card.products ?? []).map((p) => ({ ...validate(p), from: "card" })),
    ...(pack?.products?.filter((p) => !cardIds.has(p.id)).map((p) => ({ ...validate(p), from: pack.id })) ?? []),
  ]
  const asked = raw.map((p) => {
    const text = expand(p.text, names)
    // a blank judge is no judge: nothing to ask (as context.ts `loreResource` reads an entry's)
    const { judge: raw, ...bare } = p
    const judge = raw?.trim() ? expand(raw.trim(), names) : undefined
    const q = judge === undefined ? bare : { ...bare, judge }
    return text === p.text ? q : { ...q, text, rawText: p.text }
  })

  // ───────── entries, the quick inputs, the format keys, the lexicon ─────────
  // `/` joins row and entry, `#` joins entry and section: an entry id holding either is refused; sections mirror card
  // lore's ceiling (8) and non-empty unique `#`-free ids with non-empty text.
  const written =
    pack?.entries?.flatMap((e) => {
      const from = pack.id
      const label = e.title?.trim()
      const why = entryProblem(e)
      if (e.enabled === false) {
        // Unselected mutually-exclusive palette options are not omitted entries.
        if (e.tag === undefined) {
          omitted.push({
            category: "entry",
            id: e.id,
            ...(label && { label }),
            reason: "disabled",
            preview: e.text,
            source: sourceOf("pack", from, `entries.${e.id}`, {
              label,
              entryId: `${from}/${e.id}`,
              ...(!why && { resourceId: entryResourceId("pack", `${from}/${e.id}`) }),
              rawText: e.text,
            }),
          })
        }
        return []
      }
      if (!why) return [{ ...e, id: `${from}/${e.id}`, from }]
      const source = sourceOf("pack", from, `entries.${e.id}`, {
        ...(label && { label }),
        entryId: e.id,
        rawText: e.text,
      })
      dropped.push({ from, kind: "entry", id: e.id, why })
      omitted.push({
        category: "entry",
        id: e.id,
        ...(label && { label }),
        reason: "invalid",
        detail: why,
        preview: e.text,
        source,
      })
      return []
    }) ?? []
  const entrySources = Object.fromEntries(
    written.flatMap((e) => {
      const short = e.id.slice(e.from.length + 1)
      const label = e.title?.trim()
      return [
        [
          e.id,
          sourceOf("pack", e.from, `entries.${short}`, {
            ...(label && { label }),
            entryId: e.id,
            resourceId: entryResourceId("pack", e.id),
            rawText: e.text,
          }),
        ],
        ...(e.sections ?? []).map((s) => {
          const secLabel = s.title?.trim()
          return [
            `${e.id}#${s.id}`,
            sourceOf("pack", e.from, `entries.${short}.sections.${s.id}`, {
              ...(secLabel && { label: secLabel }),
              entryId: e.id,
              sectionId: s.id,
              resourceId: entryResourceId("pack", e.id, s.id),
              rawText: s.text,
            }),
          ] as const
        }),
      ]
    }),
  )
  const entries = written.map((e) => ({
    ...e,
    ...(e.title !== undefined && { title: expand(e.title, names) }),
    ...(e.summary !== undefined && { summary: expand(e.summary, names) }),
    ...(e.judge !== undefined && { judge: expand(e.judge, names) }),
    text: expand(e.text, names),
    ...(e.sections && {
      sections: e.sections.map((s) => ({
        ...s,
        ...(s.title !== undefined && { title: expand(s.title, names) }),
        text: expand(s.text, names),
      })),
    }),
  }))
  const allSnippets = pack?.snippets?.map((item) => ({ ...item, from: pack.id })) ?? []
  const quick = allSnippets.map((s) => ({
    ...s,
    text: expand(s.text, names),
    ...(s.after !== undefined && { after: expand(s.after, names) }),
  }))

  // every text that goes out, or that a client fills and sends: what a player may be asked to name
  const out = [
    profile,
    ...card.fiction.flatMap((x) => x.text ?? []),
    ...card.greetings.flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...(card.passages ?? []).flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...card.lore
      .filter((e) => e.enabled !== false)
      .map(normalizeLore)
      .flatMap((e) => [
        ...(e.title ? [e.title] : []),
        ...(e.summary ? [e.summary] : []),
        ...(e.judge ? [e.judge] : []),
        ...e.layers,
        ...(e.sections ?? []).flatMap((s) => [s.title ?? "", s.text]),
      ]),
    ...written.flatMap(entryTexts),
    ...card.guard,
    ...(card.rules.readouts ?? []).flatMap((q) => readoutTexts(q).map(([, t]) => t)),
    ...raw.flatMap((p) => [p.text, p.judge ?? ""]),
    ...allSnippets.flatMap((s) => [s.text, s.after ?? ""]),
    ...(pack?.polish?.judges ?? []).filter((j) => j.enabled !== false).flatMap((j) => [j.label, j.judge]),
  ]
  const standing: Slotted[] = []
  const tailEntries: typeof frameEntries = []
  const place = (
    from: From,
    at: "head" | "tail" | undefined,
    id: string,
    text: string,
    label: string | undefined,
    source: SourceRef,
  ) => {
    if (!at || !text.trim()) return
    if (at === "tail") tailEntries.push({ item: { id, text, label, at, from }, source })
    else standing.push({ role: "system", text, label, source })
  }
  for (const raw of card.lore) {
    const e = normalizeLore(raw)
    const source = sourceOf("card", "card", "lore." + e.id, {
      entryId: e.id,
      resourceId: entryResourceId("card", e.id),
      rawText: e.layers[0],
    })
    if (e.enabled === false) omitted.push({ category: "entry", id: e.id, reason: "disabled", source })
    else if (e.position)
      place("card", e.position, e.id, expand(e.layers[0], names), e.title && expand(e.title, names), source)
  }
  for (const e of entries) place(e.from, fixedPosition(e), e.id, e.text, e.title, entrySources[e.id])
  return {
    resolved: {
      standing,
      frame: frameEntries.map((x) => x.item),
      tail: tailEntries.map((x) => x.item),
      products: asked,
      entries,
      lexicon: (() => {
        const packPatterns = new Set((pack?.lexicon ?? []).map((e) => e.pattern.trim()).filter(Boolean))
        const out: Item<LexiconEntry>[] = []
        for (const e of card.lexicon ?? []) {
          const key = e.pattern.trim()
          if (key && packPatterns.has(key)) continue
          out.push({ ...e, from: "card" })
        }
        if (pack) {
          for (const e of pack.lexicon ?? []) out.push({ ...e, from: pack.id })
        }
        return out
      })(),
      ...(pack?.polish && {
        polish: {
          ...pack.polish,
          ...(pack.polish.judges && {
            judges: pack.polish.judges.map((j) => ({
              ...j,
              label: expand(j.label, names),
              judge: expand(j.judge, names),
            })),
          }),
        },
      }),
      snippets: quick,
      format: pack?.format?.map((item) => ({ ...item, from: pack.id })) ?? [],
      names,
      holes: unfilled(out.join("\n"), names).filter((k) => k !== "user" || card.hasPlayerCharacter !== false),
      dropped,
    },
    omitted,
    sources: {
      frame: frameEntries.map((x) => x.source),
      tail: tailEntries.map((x) => x.source),
      entries: entrySources,
    },
  }
}

/** The one place a layer is merged. Pure; called once per request; never throws for a player's row. */
export const resolve = (card: Card, rows: Rows): Resolved => resolveWithTrace(card, rows).resolved

/** The effective catalogs in force for `card` and `rows` (first round: the card's own). */
export const catalogsOf = (card: Card, _rows: Rows = {}): readonly Catalog[] => card.catalogs ?? []

/** Standing context is assembled server-side; previews expose authored pack data. */
export const shown = (resolved: Resolved) => {
  const { standing: _standing, frame, ...view } = resolved
  return {
    ...view,
    frame: frame.map((item) =>
      item.from === "card" && item.persona ? { ...item, persona: { name: item.persona.name } } : item,
    ),
  }
}
