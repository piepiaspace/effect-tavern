import { JsonPointer, JsonSchema, Schema, SchemaAST, SchemaRepresentation } from "effect"

export { partialJsonSchema } from "./partial-json-schema.ts"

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
  if (Array.isArray(raw)) {
    const out: StateBand[] = []
    for (const item of raw) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "string" &&
        typeof (item as Record<string, unknown>).min === "number" &&
        typeof (item as Record<string, unknown>).label === "string"
      ) {
        out.push({
          id: (item as Record<string, unknown>).id as string,
          min: (item as Record<string, unknown>).min as number,
          label: (item as Record<string, unknown>).label as string,
        })
      }
    }
    return out.length ? out.toSorted((a, b) => a.min - b.min) : undefined
  }
  if (raw && typeof raw === "object") {
    const out: StateBand[] = []
    for (const [id, min] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof min === "number" && Number.isFinite(min)) out.push({ id, min, label: id })
    }
    return out.length ? out.toSorted((a, b) => a.min - b.min) : undefined
  }
  return undefined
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

export const pointerToTokens = (path: string): readonly string[] => {
  if (path === "") return []
  if (path.startsWith("/")) return path.slice(1).split("/").map(JsonPointer.unescapeToken)
  return path.split(".").filter(Boolean)
}

/** A field's path as an author writes it: `scene.place`. */
export const dottedPath = (pointer: string) => pointerToTokens(pointer).join(".")
/** A field's place in the card: its node in the state schema. */
export const schemaPathOf = (pointer: string) =>
  "state.schema" +
  pointerToTokens(pointer)
    .map((t) => (/^\d+$|^-$/.test(t) ? ".items" : ".properties." + t))
    .join("")

export const tokensToPointer = (tokens: readonly string[]): string =>
  tokens.length === 0 ? "" : "/" + tokens.map(JsonPointer.escapeToken).join("/")

export const normalizePointer = (path: string): string => tokensToPointer(pointerToTokens(path))

const MISSING = Symbol("missing")
const traversePointer = (doc: unknown, path: string): unknown => {
  let cur: unknown = doc
  for (const token of pointerToTokens(path)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return MISSING
    if (Array.isArray(cur)) {
      const idx = Number(token)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return MISSING
      cur = cur[idx]
    } else {
      if (!Object.hasOwn(cur, token)) return MISSING
      cur = (cur as Record<string, unknown>)[token]
    }
  }
  return cur
}

export const getAtPointer = (doc: unknown, path: string): unknown => {
  const v = traversePointer(doc, path)
  return v === MISSING ? undefined : v
}

export const hasAtPointer = (doc: unknown, path: string): boolean => traversePointer(doc, path) !== MISSING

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

const unwrapAst = (ast: SchemaAST.AST): SchemaAST.AST => {
  let cur = ast
  while (cur._tag === "Suspend" || cur._tag === "Union") {
    if (cur._tag === "Suspend") cur = cur.thunk()
    else {
      const nonNull = cur.types.filter((t) => t._tag !== "Null" && t._tag !== "Undefined")
      if (nonNull.length === 1) cur = nonNull[0]!
      else break
    }
  }
  return cur
}

export const resolveAstAtTokens = (ast: SchemaAST.AST, tokens: readonly string[]): SchemaAST.AST | undefined => {
  let cur: SchemaAST.AST = ast
  for (const token of tokens) {
    cur = unwrapAst(cur)
    if (cur._tag === "Objects") {
      const prop = cur.propertySignatures.find((p) => String(p.name) === token)
      if (prop) {
        cur = prop.type
        continue
      }
      if (cur.indexSignatures.length > 0) {
        cur = cur.indexSignatures[0].type
        continue
      }
      return undefined
    }
    if (cur._tag === "Arrays") {
      const idx = Number(token)
      if (Number.isInteger(idx) && idx >= 0 && idx < cur.elements.length) {
        cur = cur.elements[idx]!
        continue
      }
      if (cur.rest.length > 0) {
        cur = cur.rest[0]!
        continue
      }
      return undefined
    }
    return undefined
  }
  return cur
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

const mapSchemaChildren = (
  obj: Record<string, unknown>,
  fn: (node: unknown, inItems: boolean) => unknown,
  inItems: boolean,
  skip?: ReadonlySet<string>,
): Record<string, unknown> | typeof CLOSED => {
  const out: Record<string, unknown> = {}
  const removedProps = new Set<string>()
  for (const [k, v] of Object.entries(obj)) {
    if (skip?.has(k) && !inItems) continue
    if (k === "properties" || k === "$defs" || k === "definitions") {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const map: Record<string, unknown> = {}
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          const next = fn(pv, inItems)
          if (next === CLOSED) {
            if (k === "properties") removedProps.add(pk)
          } else {
            map[pk] = next
          }
        }
        out[k] = map
      } else {
        out[k] = v
      }
    } else if (k === "items" || k === "prefixItems") {
      const next = fn(v, true)
      if (next === CLOSED) return CLOSED
      out[k] = next
    } else if (k === "additionalProperties" || k === "anyOf" || k === "oneOf" || k === "allOf") {
      const next = fn(v, inItems)
      if (next === CLOSED) {
        if (k === "additionalProperties") out[k] = false
        else return CLOSED
      } else {
        out[k] = next
      }
    } else {
      out[k] = v
    }
  }
  if (removedProps.size > 0 && Array.isArray(out.required)) {
    if ((out.required as unknown[]).some((r) => typeof r === "string" && removedProps.has(r))) {
      return CLOSED
    }
  }
  return out
}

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
  const walk = (node: unknown, inItems: boolean): unknown => {
    if (!node || typeof node !== "object") return node
    if (Array.isArray(node)) {
      const next = node.map((item) => walk(item, inItems))
      return next.includes(CLOSED) ? CLOSED : next
    }
    const obj = node as Record<string, unknown>
    if (typeof obj["x-catalog"] === "string") {
      const cat = catalogs.find((c) => c.id === obj["x-catalog"])
      if (cat) {
        const ids = cat.items.filter((it) => it.when === undefined || isOpen(it.when)).map((it) => it.id)
        if (ids.length === 0) return CLOSED
        const out = mapSchemaChildren(obj, walk, inItems)
        if (out === CLOSED) return CLOSED
        out.type = "string"
        out.enum = ids
        return out
      }
    }
    return mapSchemaChildren(obj, walk, inItems)
  }
  const result = walk(schema, false)
  return result === CLOSED ? undefined : (result as Record<string, unknown>)
}

export const compileJsonSchema = (schema: Record<string, unknown>): Schema.Top => {
  const doc = JsonSchema.fromSchemaDraft2020_12(schema)
  return SchemaRepresentation.fromJsonSchemaDocument(doc, {
    // oxlint-disable-next-line effecttsgo/experimental-api-usage -- object closing after composition is required to preserve allOf semantics.
    closeObjects: true,
    includeAnnotationKey: (key) => key.startsWith("x-"),
    patterns: "apply",
  })
}
