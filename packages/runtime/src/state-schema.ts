import { JsonSchema, Schema, SchemaRepresentation } from "effect"
import { mapSchemaChildren, SCHEMA_OMIT } from "@effect-tavern/provider/src/json-schema.ts"
import { pointerToTokens, tokensToPointer } from "./state-meta.ts"

export { partialJsonSchema } from "./partial-json-schema.ts"
export {
  getAtPointer,
  hasAtPointer,
  MISSING,
  normalizePointer,
  pointerToTokens,
  resolvePointer,
  stepToken,
  tokensToPointer,
} from "./state-meta.ts"

export const StateBand = Schema.Struct({
  id: Schema.String,
  min: Schema.Finite,
  label: Schema.String,
})
export type StateBand = typeof StateBand.Type

export interface StateAnnotations {
  readonly label?: string
  readonly group?: string
  /** `"x-hidden": true`: visibility alone. Never shown to the player or the narrator (no status row, no
   *  `<turn_state>`); record still reads and writes it like any field, and the player's edit may set it. A hidden field
   *  record must not touch carries `"x-authority": "logic"` too: the two marks are apart. */
  readonly hidden?: boolean
  /** `"x-authority": "logic"`: who writes, apart from who sees. card.logic alone writes the field and all under it (its
   *  `act`, and the `normalize` it runs); record and the player only read it (state-authority.ts). */
  readonly authority?: "logic"
  readonly start?: boolean
  readonly view?: "gauge" | "scale"
  readonly fold?: "append" | "latest"
  readonly catalog?: string
  readonly prompt?: string
  readonly description?: string
  readonly bands?: readonly StateBand[]
}

const parseBands = (raw: unknown): readonly StateBand[] | undefined => {
  if (!raw || typeof raw !== "object") return undefined
  const out: StateBand[] = Array.isArray(raw)
    ? raw.flatMap((item) =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.min === "number" &&
        typeof item.label === "string"
          ? [{ id: item.id, min: item.min, label: item.label }]
          : [],
      )
    : Object.entries(raw).flatMap(([id, min]) =>
        typeof min === "number" && Number.isFinite(min) ? [{ id, min, label: id }] : [],
      )
  return out.length ? out.toSorted((a, b) => a.min - b.min) : undefined
}

export const repAnnotations = (rep: SchemaRepresentation.Representation): Schema.Annotations.Annotations | undefined =>
  rep._tag === "Reference" ? undefined : rep.annotations

export const readAnnotations = (ann?: Schema.Annotations.Annotations): StateAnnotations => {
  if (!ann) return {}
  const a = ann as Record<string, unknown>
  const bands = parseBands(a["x-bands"])
  const view = a["x-view"] === "gauge" || a["x-view"] === "scale" ? a["x-view"] : undefined
  const fold = a["x-fold"] === "append" || a["x-fold"] === "latest" ? a["x-fold"] : undefined
  return {
    ...(typeof a["x-label"] === "string"
      ? { label: a["x-label"] }
      : typeof a["title"] === "string"
        ? { label: a["title"] }
        : {}),
    ...(typeof a["x-group"] === "string" ? { group: a["x-group"] } : {}),
    ...(a["x-hidden"] === true ? { hidden: true } : {}),
    ...(a["x-authority"] === "logic" ? { authority: "logic" as const } : {}),
    ...(a["x-start"] === true ? { start: true } : {}),
    ...(view ? { view } : {}),
    ...(fold ? { fold } : {}),
    ...(typeof a["x-catalog"] === "string" ? { catalog: a["x-catalog"] } : {}),
    ...(typeof a["x-prompt"] === "string" ? { prompt: a["x-prompt"] } : {}),
    ...(typeof a["description"] === "string" ? { description: a["description"] } : {}),
    ...(bands ? { bands } : {}),
  }
}

export const mergeAnnotations = (outer: StateAnnotations, inner: StateAnnotations): StateAnnotations => ({
  ...inner,
  ...outer,
})

// ───────── JSON Pointer Utilities ─────────

/** A field's path as an author writes it: `scene.place`. */
export const dottedPath = (pointer: string) => pointerToTokens(pointer).join(".")
/** A field's place in the card: its node in the state schema. An index, `-` or a list's `*` is its items; a map's `*`
 *  (`isMap` of the path before it) is its `additionalProperties`. */
export const schemaPathOf = (pointer: string, isMap: (pointer: string) => boolean = () => false) => {
  const tokens = pointerToTokens(pointer)
  return (
    "state.schema" +
    tokens
      .map((t, i) =>
        t === "*" && isMap(tokensToPointer(tokens.slice(0, i)))
          ? ".additionalProperties"
          : /^\d+$|^-$|^\*$/.test(t)
            ? ".items"
            : ".properties." + t,
      )
      .join("")
  )
}

// ───────── Representation Inspection ─────────

export type FieldKind =
  | "integer"
  | "number"
  | "string"
  | "boolean"
  | "enum"
  | "object"
  | "array"
  | "null"
  | "union"
  | "unknown"

export const deref = (
  rep: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
  seen = new Set<string>(),
): SchemaRepresentation.Representation => {
  let cur = rep
  while (cur._tag === "Reference" || cur._tag === "Suspend") {
    if (cur._tag === "Suspend") cur = cur.thunk
    else {
      if (seen.has(cur.$ref)) break
      seen.add(cur.$ref)
      const target = refs[cur.$ref]
      if (!target) break
      cur = target
    }
  }
  return cur
}

const extractBounds = (
  checks: readonly SchemaRepresentation.Check[],
): { isInt: boolean; min?: number; max?: number } => {
  let isInt = false
  let min: number | undefined
  let max: number | undefined
  const visit = (c: SchemaRepresentation.Check) => {
    if (c._tag === "FilterGroup") {
      for (const sub of c.checks) visit(sub)
      return
    }
    const r = c.representation
    if (!r) return
    const id = r.id.replace(/^effect\/schema\//, "")
    const p = r.payload as Record<string, unknown> | null
    if (id === "isInt") isInt = true
    else if (id === "isGreaterThanOrEqualTo" && typeof p?.minimum === "number")
      min = min === undefined ? p.minimum : Math.max(min, p.minimum)
    else if (id === "isGreaterThan" && typeof p?.exclusiveMinimum === "number")
      min = min === undefined ? p.exclusiveMinimum : Math.max(min, p.exclusiveMinimum)
    else if (id === "isLessThanOrEqualTo" && typeof p?.maximum === "number")
      max = max === undefined ? p.maximum : Math.min(max, p.maximum)
    else if (id === "isLessThan" && typeof p?.exclusiveMaximum === "number")
      max = max === undefined ? p.exclusiveMaximum : Math.min(max, p.exclusiveMaximum)
    else if (id === "isBetween" && typeof p?.minimum === "number" && typeof p?.maximum === "number") {
      min = min === undefined ? p.minimum : Math.max(min, p.minimum)
      max = max === undefined ? p.maximum : Math.min(max, p.maximum)
    }
  }
  for (const c of checks) visit(c)
  return { isInt, min, max }
}

export const classify = (
  raw: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
): {
  kind: FieldKind
  nullable: boolean
  enumValues?: readonly (string | number | boolean | null)[]
  min?: number
  max?: number
} => {
  const rep = deref(raw, refs)
  if (rep._tag === "Null") return { kind: "null", nullable: true }
  if (rep._tag === "Boolean") return { kind: "boolean", nullable: false }
  if (rep._tag === "String") return { kind: "string", nullable: false }
  if (rep._tag === "Number") {
    const { isInt, min, max } = extractBounds(rep.checks)
    return { kind: isInt ? "integer" : "number", nullable: false, min, max }
  }
  if (rep._tag === "Literal") {
    const lit = rep.literal
    if (typeof lit === "string" || typeof lit === "number" || typeof lit === "boolean")
      return { kind: "enum", nullable: false, enumValues: [lit] }
    return { kind: "unknown", nullable: false }
  }
  if (rep._tag === "Enum") return { kind: "enum", nullable: false, enumValues: rep.enums.map(([, v]) => v) }
  if (rep._tag === "Objects") return { kind: "object", nullable: false }
  if (rep._tag === "Arrays") return { kind: "array", nullable: false }
  if (rep._tag === "Union") {
    const members = rep.types.map((t) => deref(t, refs))
    const nullable = members.some((m) => m._tag === "Null")
    const nonNull = members.filter((m) => m._tag !== "Null")
    if (nonNull.length === 1) {
      const inner = classify(nonNull[0], refs)
      return { ...inner, nullable: nullable || inner.nullable }
    }
    if (
      nonNull.length > 0 &&
      nonNull.every(
        (m) =>
          m._tag === "Literal" &&
          (typeof m.literal === "string" || typeof m.literal === "number" || typeof m.literal === "boolean"),
      )
    ) {
      return {
        kind: "enum",
        nullable,
        enumValues: [
          ...nonNull.map((m) => (m as SchemaRepresentation.Literal).literal as string | number | boolean),
          ...(nullable ? [null] : []),
        ],
      }
    }
    return { kind: "union", nullable }
  }
  return { kind: "unknown", nullable: false }
}

// ───────── TypeScript Signature Renderer ─────────

const formatKey = (k: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k))
const referenceTypeName = (raw: string) => {
  const name = raw.replace(/[^A-Za-z0-9_$]/g, "_")
  return /^[A-Za-z_$]/.test(name) ? name : `Ref_${name}`
}

export const renderTsType = (
  rep: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
  indent = 0,
  seen = new Set<string>(),
  referenceNames: Readonly<Record<string, string>> = {},
): string => {
  if (rep._tag === "Reference") {
    if (referenceNames[rep.$ref]) return referenceNames[rep.$ref]
    if (seen.has(rep.$ref)) return referenceTypeName(rep.$ref)
    const target = refs[rep.$ref]
    if (!target) return "unknown"
    const nextSeen = new Set(seen)
    nextSeen.add(rep.$ref)
    return renderTsType(target, refs, indent, nextSeen, referenceNames)
  }
  if (rep._tag === "Suspend") return renderTsType(rep.thunk, refs, indent, seen, referenceNames)
  switch (rep._tag) {
    case "String":
      return "string"
    case "Number":
      return "number"
    case "Boolean":
      return "boolean"
    case "Null":
      return "null"
    case "Undefined":
      return "undefined"
    case "Never":
      return "never"
    case "Any":
    case "Unknown":
    case "ObjectKeyword":
      return "unknown"
    case "Literal":
      return JSON.stringify(rep.literal)
    case "Enum":
      return rep.enums.map(([, v]) => JSON.stringify(v)).join(" | ") || "never"
    case "Union":
      return rep.types.map((t) => renderTsType(t, refs, indent, seen, referenceNames)).join(" | ") || "never"
    case "Arrays": {
      if (rep.elements.length > 0 && rep.rest.length === 0) {
        return `[${rep.elements.map((e) => `${renderTsType(e.type, refs, indent, seen, referenceNames)}${e.isOptional ? "?" : ""}`).join(", ")}]`
      }
      const item = rep.rest[0] ? renderTsType(rep.rest[0], refs, indent, seen, referenceNames) : "unknown"
      return item.includes(" | ") ? `(${item})[]` : `${item}[]`
    }
    case "Objects": {
      const pad = "  ".repeat(indent + 1)
      const closePad = "  ".repeat(indent)
      const lines: string[] = []
      for (const prop of rep.propertySignatures) {
        const key = String(prop.name)
        const ann = mergeAnnotations(
          readAnnotations(prop.annotations),
          readAnnotations(repAnnotations(deref(prop.type, refs))),
        )
        const oneLine = (s: string) => s.replace(/\s*\r?\n\s*/g, " ").trim()
        const hints: string[] = []
        if (ann.prompt) hints.push(`@x-prompt ${oneLine(ann.prompt)}`)
        else if (ann.description) hints.push(oneLine(ann.description))
        if (ann.label && ann.label !== key) hints.push(`label: ${ann.label}`)
        if (ann.hidden) hints.push(`@x-hidden (never shown to the player or the narrator; still read and written)`)
        if (ann.authority) hints.push(`@x-authority logic (read-only: card.logic writes it)`)
        if (ann.fold) hints.push(`@x-fold ${ann.fold}`)
        if (ann.catalog) hints.push(`@x-catalog ${ann.catalog}`)
        const comment = hints.length ? ` // ${hints.join(" | ")}` : ""
        lines.push(
          `${pad}${formatKey(key)}${prop.isOptional ? "?" : ""}: ${renderTsType(prop.type, refs, indent + 1, seen, referenceNames)};${comment}`,
        )
      }
      for (const idx of rep.indexSignatures) {
        lines.push(`${pad}[key: string]: ${renderTsType(idx.type, refs, indent + 1, seen, referenceNames)};`)
      }
      return lines.length ? `{\n${lines.join("\n")}\n${closePad}}` : "Record<string, never>"
    }
    default:
      return "unknown"
  }
}

// ───────── Shared JSON Schema Transforms ─────────

export interface CatalogLike {
  readonly id: string
  readonly items: readonly { readonly id: string; readonly when?: unknown }[]
}

const CLOSED = Symbol("closed-catalog")

/**
 * Resolves `x-catalog` annotations to live `enum` values of currently-open catalog items.
 * Returns `undefined` when a required field or array element's catalog has 0 open items (so callers can skip the
 * request cleanly instead of emitting unsupported JSON Schema `not: {}` to upstream LLM providers).
 */
export const resolveCatalogsInJsonSchema = (
  schema: Record<string, unknown>,
  catalogs: readonly CatalogLike[],
  isOpen: (when: unknown) => boolean = () => true,
): Record<string, unknown> | undefined => {
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== "object") return node
    if (Array.isArray(node)) {
      const next = node.map(walk)
      return next.includes(CLOSED) ? CLOSED : next
    }
    const obj = node as Record<string, unknown>
    const cat = typeof obj["x-catalog"] === "string" ? catalogs.find((c) => c.id === obj["x-catalog"]) : undefined
    const enumIds = cat?.items.filter((it) => it.when === undefined || isOpen(it.when)).map((it) => it.id)
    if (enumIds && !enumIds.length) return CLOSED
    let closed = false
    const removed = new Set<string>()
    const out = mapSchemaChildren(
      obj,
      (child, k, subKey) => {
        const next = walk(child)
        if (next !== CLOSED) return next
        if (k === "properties") {
          removed.add(String(subKey))
          return SCHEMA_OMIT
        }
        if (k === "$defs" || k === "definitions") return SCHEMA_OMIT
        if (k === "additionalProperties") return false
        closed = true
        return SCHEMA_OMIT
      },
      true,
    )
    if (closed || (removed.size && Array.isArray(out.required) && out.required.some((r) => removed.has(String(r)))))
      return CLOSED
    return enumIds ? { ...out, type: "string", enum: enumIds } : out
  }
  const result = walk(schema)
  return result === CLOSED ? undefined : (result as Record<string, unknown>)
}

/** Unique `x-catalog` IDs referenced anywhere in `schema`, in deterministic discovery order. */
export const referencedCatalogIds = (schema: Record<string, unknown>): readonly string[] => {
  const ids = new Set<string>()
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const obj = node as Record<string, unknown>
    if (typeof obj["x-catalog"] === "string") ids.add(obj["x-catalog"])
    for (const v of Object.values(obj)) walk(v)
  }
  walk(schema)
  return [...ids]
}

/** Canonical cache key covering all referenced catalog definitions, item IDs, and open status. */
export const catalogCacheKey = (
  refIds: readonly string[],
  catalogs: readonly CatalogLike[],
  isOpen: (when: unknown) => boolean = () => true,
): string => {
  if (!refIds.length || !catalogs.length) return ""
  return JSON.stringify(
    refIds.map((id) => {
      const cat = catalogs.find((c) => c.id === id)
      return [id, cat ? cat.items.filter((it) => it.when === undefined || isOpen(it.when)).map((it) => it.id) : null]
    }),
  )
}

/** Bounded per-lifecycle schema variant cache (max 64 variants). */
export const memoSchemaVariant = <V>(variants: Map<string, V>, key: string, make: () => V): V => {
  if (variants.has(key)) return variants.get(key)!
  const value = make()
  if (variants.size >= 64) {
    const oldest = variants.keys().next().value
    if (oldest !== undefined) variants.delete(oldest)
  }
  variants.set(key, value)
  return value
}

export const compileJsonSchema = (schema: Record<string, unknown>): Schema.Top => {
  const doc = JsonSchema.fromSchemaDraft2020_12(schema)
  return SchemaRepresentation.fromJsonSchemaDocument(doc, {
    // object closing after composition is required to preserve allOf semantics.
    // @effect-diagnostics-next-line experimentalApiUsage:off
    closeObjects: true,
    includeAnnotationKey: (key) => key.startsWith("x-"),
    patterns: "apply",
  })
}
