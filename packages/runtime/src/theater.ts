import { Schema } from "effect"
import { Cond, expandState, holds, STATE_HOLE, type State } from "./cond.ts"
import { ProductId } from "./ids.ts"
import {
  catalogCacheKey,
  compileJsonSchema,
  memoSchemaVariant,
  referencedCatalogIds,
  resolveCatalogsInJsonSchema,
} from "./state-schema.ts"

// ───────── Media & Attachment Catalogs ─────────

export const CatalogItem = Schema.Struct({
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  when: Schema.optionalKey(Cond), // pickable only while it holds; absent = always
  focus: Schema.optionalKey(Schema.Tuple([Schema.Number, Schema.Number])),
  aspect: Schema.optionalKey(Schema.String),
  variants: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type CatalogItem = typeof CatalogItem.Type

export const MediaKind = Schema.Literals(["image", "audio", "video", "font"])
export type MediaKind = typeof MediaKind.Type

export const Catalog = Schema.Struct({
  id: Schema.String,
  kind: Schema.optionalKey(MediaKind),
  /** Where the variants live: an `https://` directory, a relative directory inside the card bundle, or absent for the
   *  bundle root (media.ts `classifyCatalogBase`). A catalog with no base, no kind and no variants is a plain enum. */
  baseUrl: Schema.optionalKey(Schema.String),
  items: Schema.Array(CatalogItem),
})
export type Catalog = typeof Catalog.Type

// ───────── Companion Theaters (Reader-Facing Only) ─────────

export const DEFAULT_THEATER_SCHEMA: Readonly<Record<string, unknown>> = { type: "string" }
export const DEFAULT_COMPOSER_THEATER_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "array",
  items: DEFAULT_THEATER_SCHEMA,
  maxItems: 4,
}

/**
 * A reader-facing companion theater (e.g., character inner thoughts, forum reactions, composer move suggestions,
 * or media/illustration selectors). Never mutates world state — world state lives exclusively in `card.state`.
 *
 * `schema` is a standard JSON Schema Draft 2020-12 fragment. Its default follows `surface`: a string for `theater`,
 * or up to four strings for `composer`.
 * String properties may carry `"x-catalog": "<catalogId>"` to constrain picks to currently-open catalog items.
 */
export const Theater = Schema.Struct({
  id: ProductId,
  label: Schema.optionalKey(Schema.String),
  text: Schema.String,
  schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  when: Schema.optionalKey(Cond),
  on: Schema.optionalKey(Schema.Boolean), // default true
  trigger: Schema.optionalKey(Schema.Literals(["demand", "turn"])), // default "turn"
  surface: Schema.optionalKey(Schema.Literals(["theater", "composer"])), // default "theater"
  inputPhase: Schema.optionalKey(
    Schema.Literals(["scene", "postState"]).annotate({
      description:
        'What it reads and when it runs. "scene" (default): the settled prose with no state, beside record. "postState": after record, with the state it left. Required on a card\'s theater with `when`, an `x-catalog` or a state placeholder in `text`; a writing pack\'s theaters are always "scene".',
    }),
  ),
  judge: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Optional yes/no question evaluated over <scene> and <input> for automatic theaters (trigger: "turn"). Skips generation only on a clear no (p < LO).',
    }),
  ),
})
export type Theater = typeof Theater.Type

export const ProductRunMode = Schema.Literals(["auto", "manual", "off"])
export type ProductRunMode = typeof ProductRunMode.Type

/** Initial per-story product mode derived from an author's or pack's declared `on` and `trigger`. */
export const initialProductMode = (t: Pick<Theater, "on" | "trigger">): ProductRunMode =>
  t.on === false ? "off" : t.trigger === "demand" ? "manual" : "auto"

/** Collision-free key for a product mode choice: `${from}:${id}` (`"card:inner"` or `"${packId}:options"`). */
export const productChoiceKey = (from: string, id: string): string => `${from}:${id}`

export const isComposerTheater = (t: Pick<Theater, "surface">): boolean => t.surface === "composer"

export const isTheaterEnabled = (t: Pick<Theater, "on"> & { readonly mode?: ProductRunMode }): boolean =>
  t.mode !== undefined ? t.mode !== "off" : t.on !== false

export const isAutoTheater = (t: Pick<Theater, "on" | "trigger"> & { readonly mode?: ProductRunMode }): boolean =>
  t.mode !== undefined ? t.mode === "auto" : t.on !== false && t.trigger !== "demand"

export type TheaterInputPhase = NonNullable<Theater["inputPhase"]>

/** `scene`: written from the established scene as it lands, beside record, and given no state. `postState`: written once
 *  record is through, whatever its outcome, on the state it left. */
export const theaterInputPhase = (t: Pick<Theater, "inputPhase">): TheaterInputPhase => t.inputPhase ?? "scene"

/** The composer theaters contending for the place above the input box, which is one slot: those that are on and that no
 *  view of the card declares it draws, mounted on a turn or not. The first holds it, the others are not in play. A
 *  story's is decided once, where its layer is merged (layer.ts `Resolved.composerSlot`), and read there by all. */
export const composersFor = <T extends Pick<Theater, "id" | "surface" | "on"> & { readonly mode?: ProductRunMode }>(
  theaters: readonly T[],
  views: readonly { readonly consumes?: readonly string[] }[] = [],
): readonly T[] => {
  const viewed = new Set(views.flatMap((v) => v.consumes ?? []))
  return theaters.filter((t) => isComposerTheater(t) && isTheaterEnabled(t) && !viewed.has(t.id))
}

const theaterSchemaCaches = new WeakMap<
  Theater,
  {
    readonly raw: Readonly<Record<string, unknown>>
    readonly refIds: readonly string[]
    readonly variants: Map<string, Schema.Top | undefined>
  }
>()

/**
 * Compiles a theater's JSON Schema with live `x-catalog` filtering against the current state context.
 * Returns `undefined` when a required catalog-backed field or array element has 0 open items (skipping the model call).
 */
export const compileTheaterSchema = (
  theater: Theater,
  catalogs: readonly Catalog[] = [],
  stateContext?: State,
): Schema.Top | undefined => {
  if (theater.surface === "composer" && theater.schema !== undefined) {
    if (theater.schema.type !== "array" || (theater.schema.items as { type?: unknown })?.type !== "string") {
      throw new Error("composer schema must be an array of strings")
    }
  }
  const raw =
    theater.schema ?? (theater.surface === "composer" ? DEFAULT_COMPOSER_THEATER_SCHEMA : DEFAULT_THEATER_SCHEMA)
  let cache = theaterSchemaCaches.get(theater)
  if (!cache || cache.raw !== raw) {
    cache = { raw, refIds: referencedCatalogIds(raw), variants: new Map() }
    theaterSchemaCaches.set(theater, cache)
  }
  const isOpen = stateContext ? (when: unknown) => holds(when as Cond, stateContext) : () => true
  return memoSchemaVariant(cache.variants, catalogCacheKey(cache.refIds, catalogs, isOpen), () => {
    const resolved = catalogs.length && cache.refIds.length ? resolveCatalogsInJsonSchema(raw, catalogs, isOpen) : raw
    return resolved ? compileJsonSchema(resolved) : undefined
  })
}

/** A theater's value as one line of reading text (an export, a terminal): text as written, a list's items and an
 *  object's `key: value` pairs joined by `; `. Generic over the JSON value, never over a declared shape. */
export const renderTheater = (value: unknown): string => {
  if (value === null || value === undefined) return ""
  if (Array.isArray(value)) return value.map(renderTheater).filter(Boolean).join("; ")
  if (typeof value === "object")
    return Object.entries(value)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}: ${typeof v === "object" ? `(${renderTheater(v)})` : String(v)}`)
      .join("; ")
  return typeof value === "string" ? value : JSON.stringify(value)
}

/** A theater's prompt text with its state placeholders filled. One written in the `scene` phase is given no state, by
 *  any road: its text goes as it stands. */
export const theaterAsk = (theater: Theater, stateContext: State): string =>
  theaterInputPhase(theater) === "scene" ? theater.text : expandState(theater.text, stateContext)

/** Finds the first `x-catalog` reference in a theater's JSON Schema (used by media.ts for illustrations/bgm). */
export const catalogOfTheater = (theater: Pick<Theater, "schema">): string | undefined => {
  const walk = (node: unknown): string | undefined => {
    if (!node || typeof node !== "object") return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = walk(item)
        if (hit) return hit
      }
      return undefined
    }
    const obj = node as Record<string, unknown>
    if (typeof obj["x-catalog"] === "string") return obj["x-catalog"]
    for (const v of Object.values(obj)) {
      const hit = walk(v)
      if (hit) return hit
    }
    return undefined
  }
  return walk(theater.schema)
}

/** What of a theater reads the state: its condition, a catalog's open items, a placeholder in its words. */
export const theaterStateReads = (t: Pick<Theater, "when" | "schema" | "text">): readonly string[] => [
  ...(t.when !== undefined ? ["when"] : []),
  ...(catalogOfTheater(t) !== undefined ? ["x-catalog"] : []),
  ...(t.text.search(STATE_HOLE) >= 0 ? ["a state placeholder in text"] : []),
]

/** Why a card's theater cannot be written in the phase it declares; none when it can. */
export const inputPhaseProblem = (t: Pick<Theater, "when" | "schema" | "text" | "inputPhase">): string | undefined => {
  const reads = theaterInputPhase(t) === "scene" ? theaterStateReads(t) : []
  return reads.length
    ? `inputPhase "scene" reads no state, and this theater has ${reads.join(" and ")}: set inputPhase: "postState"`
    : undefined
}

/** What a theater must hold to wherever it is declared (e.g., judge only on automatic theaters, valid JSON Schema). */
export const checkTheater = (theater: Theater, catalogs: readonly Catalog[] = []): Theater => {
  if (theater.judge && theater.trigger === "demand") {
    throw new Error(`${theater.id}: judge applies only to automatic theaters`)
  }
  const catId = catalogOfTheater(theater)
  if (catId && catalogs.length > 0 && !catalogs.some((c) => c.id === catId)) {
    throw new Error(`${theater.id}: unknown catalog ${catId}`)
  }
  compileTheaterSchema(theater, catalogs)
  return theater
}

/** Validates a card theater's static declaration, the phase it is written in included. */
export const validateTheater = (theater: Theater, catalogs: readonly Catalog[] = []): Theater => {
  const phase = inputPhaseProblem(theater)
  if (phase) throw new Error(`${theater.id}: ${phase}`)
  return checkTheater(theater, catalogs)
}
