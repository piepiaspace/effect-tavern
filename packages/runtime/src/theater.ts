import { Schema } from "effect"
import { Cond, expandState, holds, type State } from "./cond.ts"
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
  /** A companion on this card, or the qualified id of a role offering product work. */
  agentRef: Schema.optionalKey(Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1))),
  label: Schema.optionalKey(Schema.String),
  text: Schema.String,
  schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  when: Schema.optionalKey(Cond),
  on: Schema.optionalKey(Schema.Boolean), // default true
  trigger: Schema.optionalKey(Schema.Literals(["demand", "turn"])), // default "turn"
  surface: Schema.optionalKey(Schema.Literals(["theater", "composer"])), // default "theater"
  judge: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Optional yes/no question evaluated over <scene> and <input> for automatic theaters (trigger: "turn"). Skips generation only on a clear no (p < LO).',
    }),
  ),
})
export type Theater = typeof Theater.Type

export const isComposerTheater = (t: Pick<Theater, "surface">): boolean => t.surface === "composer"

export const isAutoTheater = (t: Pick<Theater, "on" | "trigger">): boolean => t.on !== false && t.trigger !== "demand"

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

/** Expands state placeholders in a theater's prompt text. */
export const theaterAsk = (theater: Theater, stateContext: State): string => expandState(theater.text, stateContext)

/** Finds the first `x-catalog` reference in a theater's JSON Schema (used by media.ts for illustrations/bgm). */
export const catalogOfTheater = (theater: Theater): string | undefined => {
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

/** Validates a theater's static declaration (e.g., judge only on automatic theaters, valid JSON Schema). */
export const validateTheater = (theater: Theater, catalogs: readonly Catalog[] = []): Theater => {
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
