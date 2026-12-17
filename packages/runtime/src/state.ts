import { Effect, JsonPatch, JsonSchema, Schema, SchemaRepresentation } from "effect"
import { withoutLogicOwned } from "./partial-json-schema.ts"
import { isComplexRepresentation } from "./state-complexity.ts"
import { renderTsSignature, selectVisibleUnionBranch } from "./state-representation.ts"
import {
  classify,
  compileJsonSchema,
  deref,
  getAtPointer,
  hasAtPointer,
  mergeAnnotations,
  normalizePointer,
  partialJsonSchema,
  pointerToTokens,
  readAnnotations,
  repAnnotations,
  resolveAstAtTokens,
  resolveCatalogsInJsonSchema,
  tokensToPointer,
  type CatalogLike,
  type FieldKind,
  type StateAnnotations,
  type StateBand,
} from "./state-schema.ts"

import { newsState, newsStateText as formatNewsState } from "./state-news.ts"
export { parseScopePath, readScopePath } from "./state-path.ts"
export { newsState }

export {
  classify,
  compileJsonSchema,
  deref,
  getAtPointer,
  hasAtPointer,
  mergeAnnotations,
  normalizePointer,
  partialJsonSchema,
  pointerToTokens,
  readAnnotations,
  renderTsType,
  repAnnotations,
  resolveCatalogsInJsonSchema,
  StateBand,
  tokensToPointer,
  type CatalogLike,
  type FieldKind,
  type StateAnnotations,
} from "./state-schema.ts"
export { renderTsSignature, selectVisibleUnionBranch } from "./state-representation.ts"
export const JsonPatchOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    path: Schema.String,
    value: Schema.Json,
    description: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("remove"),
    path: Schema.String,
    description: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("replace"),
    path: Schema.String,
    value: Schema.Json,
    description: Schema.optionalKey(Schema.String),
  }),
])
export type JsonPatchOp = typeof JsonPatchOp.Type
export const JsonPatchSchema = Schema.Array(JsonPatchOp)

export const StateSpec = Schema.Struct({ schema: Schema.Record(Schema.String, Schema.Unknown), initial: Schema.Json })
export type StateSpec = typeof StateSpec.Type
export const CardLogic = Schema.Union([Schema.String, Schema.Struct({ source: Schema.String })])
export type CardLogic = typeof CardLogic.Type
export const cardLogicSource = (logic: CardLogic): string => (typeof logic === "string" ? logic : logic.source)
export class StateError extends Schema.TaggedError<StateError>()("tavern/StateError", {
  message: Schema.String,
  path: Schema.optionalKey(Schema.String),
}) {}

export interface ResolvedNode {
  readonly pointer: string
  readonly rep: SchemaRepresentation.Representation
  readonly annotations: StateAnnotations
  readonly kind: FieldKind
  readonly nullable: boolean
  readonly optional: boolean
  readonly enumValues?: readonly (string | number | boolean | null)[]
  readonly min?: number
  readonly max?: number
  readonly validate?: (value: unknown) => Schema.Json
  readonly jsonSchema?: () => JsonSchema.Document<"draft-2020-12">
}

export interface CompiledState {
  readonly spec: StateSpec
  readonly jsonSchema: JsonSchema.Document<"draft-2020-12">
  readonly codec: Schema.Top
  readonly representation: SchemaRepresentation.Document
  readonly initial: Schema.Json
  readonly tsSignature: string
  readonly isEmpty: boolean
  readonly isComplex: boolean
  readonly validate: (value: unknown) => Schema.Json
  readonly validateEffect: (value: unknown) => Effect.Effect<Schema.Json, StateError>
  readonly resolvePointer: (path: string) => ResolvedNode | undefined
  readonly listFields: () => readonly ResolvedNode[]
  readonly visibleState: (state: Schema.Json) => Schema.Json
  readonly newsState: (state: Schema.Json) => Schema.Json
  readonly newsStateText: (state: Schema.Json) => string | undefined
  readonly bandOf: (path: string, value: unknown) => StateBand | undefined
  readonly bakePatch: (
    base: Schema.Json,
    draft: Schema.Json,
    normalize?: (next: Schema.Json, prev: Schema.Json) => Schema.Json,
  ) => JsonPatch.JsonPatch
  readonly setAtPointer: (doc: Schema.Json, path: string, value: Schema.Json) => JsonPatch.JsonPatch
}

/** A field's shown name: its `x-label`, else its path as an author writes it (`scene.place`, no leading slash). */
export const fieldLabel = (node: Pick<ResolvedNode, "annotations" | "pointer">): string =>
  node.annotations.label ?? (pointerToTokens(node.pointer).join(".") || node.pointer)

export interface FieldMeta {
  readonly label: string
  readonly min?: number
  readonly max?: number
  readonly ratio?: number // where a bounded number stands between its min and max, 0..1 (a view's gauge)
  readonly band?: string
  readonly bandLabel?: string
}

/** Every field's metadata on one state, keyed by its pointer and by its dot path (`meta.好感度.band` in a Cond or a
 *  view, `meta["/好感度"]` in code). One reading for the fold's Conds and the views. */
export const fieldMeta = (compiled: CompiledState, state: unknown): Record<string, FieldMeta> => {
  const out: Record<string, FieldMeta> = {}
  for (const f of compiled.listFields()) {
    const value = getAtPointer(state, f.pointer)
    const band = compiled.bandOf(f.pointer, value)
    const ratio =
      typeof value === "number" && f.min !== undefined && f.max !== undefined && f.max > f.min
        ? (Math.min(f.max, Math.max(f.min, value)) - f.min) / (f.max - f.min)
        : undefined
    const entry: FieldMeta = {
      label: fieldLabel(f),
      ...(f.min !== undefined && { min: f.min }),
      ...(f.max !== undefined && { max: f.max }),
      ...(ratio !== undefined && { ratio }),
      ...(band && { band: band.id, bandLabel: band.label }),
    }
    out[f.pointer] = entry
    out[pointerToTokens(f.pointer).join(".")] = entry
  }
  return out
}

export const EMPTY_STATE_SPEC: StateSpec = {
  schema: { type: "object", properties: {}, additionalProperties: false },
  initial: {},
}

export const compileState = (spec: StateSpec = EMPTY_STATE_SPEC): CompiledState => {
  // a Cond or a view reads these heads as their own namespaces (cond.ts `lookup`): a state key there would be shadowed
  const props = (spec.schema as { properties?: Record<string, unknown> }).properties ?? {}
  for (const key of ["state", "derived", "lore", "meta"])
    if (Object.hasOwn(props, key)) throw new StateError({ message: `/${key}: reserved state key`, path: `/${key}` })
  const jsonSchema = JsonSchema.fromSchemaDraft2020_12(spec.schema)
  const codec = SchemaRepresentation.fromJsonSchemaDocument(jsonSchema, {
    // oxlint-disable-next-line effecttsgo/experimental-api-usage -- closing after composition is required to preserve allOf semantics.
    closeObjects: true,
    includeAnnotationKey: (key) => key.startsWith("x-"),
    patterns: "apply",
  })
  const representation = SchemaRepresentation.toRepresentation(codec.ast)
  const decodeSync = Schema.decodeUnknownSync(codec as Schema.Codec<Schema.Json>)
  const validate = (value: unknown): Schema.Json => {
    try {
      return decodeSync(value, { onExcessProperty: "error" })
    } catch (cause) {
      throw new StateError({ message: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  const validateEffect = (value: unknown): Effect.Effect<Schema.Json, StateError> =>
    Effect.try({
      try: () => validate(value),
      catch: (e) =>
        e instanceof StateError ? e : new StateError({ message: e instanceof Error ? e.message : String(e) }),
    })

  const initial = validate(spec.initial)
  const tsSignature = renderTsSignature(representation.representation, representation.references)

  const rootRep = deref(representation.representation, representation.references)
  // a closed object (`additionalProperties: false`) carries an index signature of Never: it admits no key
  const openKeys =
    rootRep._tag === "Objects"
      ? rootRep.indexSignatures.filter((s) => deref(s.type, representation.references)._tag !== "Never")
      : []
  const isEmpty = rootRep._tag === "Objects" && rootRep.propertySignatures.length === 0 && openKeys.length === 0
  const isComplex = isComplexRepresentation(representation.representation, representation.references)

  const pointerCache = new Map<string, ResolvedNode | undefined>()
  const resolvePointer = (path: string): ResolvedNode | undefined => {
    const key = normalizePointer(path)
    if (pointerCache.has(key)) return pointerCache.get(key)
    const tokens = pointerToTokens(key)
    let cur: SchemaRepresentation.Representation = representation.representation
    let outerAnn: StateAnnotations = {}
    let inheritedHidden = readAnnotations(repAnnotations(deref(cur, representation.references))).hidden === true
    let optional = false
    for (const token of tokens) {
      cur = deref(cur, representation.references)
      if (cur._tag === "Union") {
        const nonNull = cur.types.map((t) => deref(t, representation.references)).filter((t) => t._tag !== "Null")
        if (nonNull.length === 1) cur = nonNull[0]!
      }
      inheritedHidden ||= readAnnotations(repAnnotations(deref(cur, representation.references))).hidden === true
      if (cur._tag === "Objects") {
        const prop = cur.propertySignatures.find((p) => String(p.name) === token)
        if (prop) {
          outerAnn = readAnnotations(prop.annotations)
          inheritedHidden ||= outerAnn.hidden === true
          optional = prop.isOptional
          cur = prop.type
          continue
        }
        const liveIdx = cur.indexSignatures.find((idx) => deref(idx.type, representation.references)._tag !== "Never")
        if (liveIdx) {
          outerAnn = {}
          optional = true
          cur = liveIdx.type
          continue
        }
        pointerCache.set(key, undefined)
        return undefined
      }
      if (cur._tag === "Arrays") {
        const idx = Number(token)
        if (Number.isInteger(idx) && idx >= 0 && idx < cur.elements.length) {
          const el = cur.elements[idx]
          outerAnn = readAnnotations(el.annotations)
          optional = el.isOptional
          cur = el.type
          continue
        }
        if (cur.rest.length > 0) {
          outerAnn = {}
          optional = true
          cur = cur.rest[0]!
          continue
        }
        pointerCache.set(key, undefined)
        return undefined
      }
      pointerCache.set(key, undefined)
      return undefined
    }
    const target = deref(cur, representation.references)
    inheritedHidden ||= readAnnotations(repAnnotations(target)).hidden === true
    const annotations = {
      ...mergeAnnotations(outerAnn, readAnnotations(repAnnotations(target))),
      ...(inheritedHidden ? { hidden: true } : {}),
    }
    const info = classify(target, representation.references)
    const subAst = resolveAstAtTokens(codec.ast, tokens)
    const subDecode = subAst ? Schema.decodeUnknownSync(Schema.make<Schema.Codec<Schema.Json>>(subAst)) : undefined
    let projectedSchema: JsonSchema.Document<"draft-2020-12"> | undefined
    const resolved: ResolvedNode = {
      pointer: tokensToPointer(tokens),
      rep: target,
      annotations,
      kind: info.kind,
      nullable: info.nullable,
      optional,
      ...(info.enumValues ? { enumValues: info.enumValues } : {}),
      ...(info.min !== undefined ? { min: info.min } : {}),
      ...(info.max !== undefined ? { max: info.max } : {}),
      ...(subDecode
        ? {
            validate: (v: unknown) => {
              try {
                return subDecode(v, { onExcessProperty: "error" })
              } catch (cause) {
                throw new StateError({
                  message: cause instanceof Error ? cause.message : String(cause),
                  path: tokensToPointer(tokens),
                })
              }
            },
          }
        : {}),
      jsonSchema: () =>
        (projectedSchema ??= SchemaRepresentation.toJsonSchemaDocument(
          {
            representation: target,
            references: representation.references,
          },
          { includeAnnotationKey: (key) => key.startsWith("x-") },
        )),
    }
    pointerCache.set(key, resolved)
    return resolved
  }

  let cachedFields: readonly ResolvedNode[] | undefined
  const listFields = (): readonly ResolvedNode[] => {
    if (cachedFields) return cachedFields
    const out: ResolvedNode[] = []
    const walk = (
      rep: SchemaRepresentation.Representation,
      tokens: readonly string[],
      inheritedGroup?: string,
      inheritedHidden?: boolean,
      seen = new Set<string>(),
    ) => {
      if (rep._tag === "Reference") {
        if (seen.has(rep.$ref)) return
        const target = representation.references[rep.$ref]
        if (!target) return
        const nextSeen = new Set(seen)
        nextSeen.add(rep.$ref)
        walk(target, tokens, inheritedGroup, inheritedHidden, nextSeen)
        return
      }
      const cur = deref(rep, representation.references)
      if (cur._tag !== "Objects") return
      for (const prop of cur.propertySignatures) {
        const key = String(prop.name)
        const nextTokens = [...tokens, key]
        const resolved = resolvePointer(tokensToPointer(nextTokens))
        if (!resolved) continue
        const group = resolved.annotations.group ?? inheritedGroup
        const hidden = resolved.annotations.hidden || inheritedHidden || undefined
        const node: ResolvedNode = {
          ...resolved,
          annotations: {
            ...resolved.annotations,
            ...(group ? { group } : {}),
            ...(hidden ? { hidden: true } : {}),
          },
        }
        if (node.kind === "object") {
          const objRep = deref(node.rep, representation.references)
          if (objRep._tag === "Objects" && objRep.propertySignatures.length > 0) {
            walk(objRep, nextTokens, group, hidden, seen)
            continue
          }
        }
        out.push(node)
      }
    }
    walk(representation.representation, [])
    cachedFields = out
    return out
  }

  const visibleState = (state: Schema.Json): Schema.Json => {
    const refs = representation.references
    const strip = (value: Schema.Json, rep: SchemaRepresentation.Representation): Schema.Json | undefined => {
      const cur = deref(rep, refs)
      if (readAnnotations(repAnnotations(cur)).hidden) return undefined
      if (value === null) return null
      if (cur._tag === "Union") {
        const branch = selectVisibleUnionBranch(cur.types, refs, value)
        return branch ? strip(value, branch) : value
      }
      if (cur._tag === "Arrays" && Array.isArray(value))
        return value
          .map((item, i) => {
            const itemRep = i < cur.elements.length ? cur.elements[i].type : cur.rest[0]
            return itemRep ? strip(item, itemRep) : item
          })
          .filter((x): x is Schema.Json => x !== undefined)
      if (cur._tag === "Objects" && typeof value === "object" && !Array.isArray(value)) {
        const out: Record<string, Schema.Json> = {}
        const props = new Map(cur.propertySignatures.map((p) => [String(p.name), p]))
        for (const [k, v] of Object.entries(value as Record<string, Schema.Json>)) {
          const prop = props.get(k)
          if (prop) {
            const ann = mergeAnnotations(
              readAnnotations(prop.annotations),
              readAnnotations(repAnnotations(deref(prop.type, refs))),
            )
            if (ann.hidden) continue
            const next = strip(v, prop.type)
            if (next !== undefined) out[k] = next
          } else if (cur.indexSignatures.length > 0) {
            const next = strip(v, cur.indexSignatures[0].type)
            if (next !== undefined) out[k] = next
          } else out[k] = v
        }
        return out
      }
      return value
    }
    return strip(state, representation.representation) ?? {}
  }

  const bandOf = (path: string, value: unknown): StateBand | undefined => {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined
    const bands = resolvePointer(path)?.annotations.bands
    if (!bands?.length) return undefined
    let active: StateBand | undefined
    for (const band of bands) if (value >= band.min) active = band
    return active
  }

  const bakePatch = (
    base: Schema.Json,
    draft: Schema.Json,
    fn?: (next: Schema.Json, prev: Schema.Json) => Schema.Json,
  ): JsonPatch.JsonPatch => {
    const valid = validate(fn ? fn(structuredClone(draft), base) : draft)
    return JsonPatch.get(base, valid)
  }

  const setAtPointer = (doc: Schema.Json, path: string, value: Schema.Json): JsonPatch.JsonPatch => {
    const pointer = normalizePointer(path)
    const node = resolvePointer(pointer)
    if (!node) throw new StateError({ message: `unknown state path: ${pointer}`, path: pointer })
    const validValue = node.validate ? node.validate(value) : value
    return [
      hasAtPointer(doc, pointer)
        ? { op: "replace", path: pointer, value: validValue }
        : { op: "add", path: pointer, value: validValue },
    ]
  }

  let visibleInitial: Schema.Json | undefined
  const visInit = () => (visibleInitial ??= visibleState(initial))
  return {
    spec,
    jsonSchema,
    codec,
    representation,
    initial,
    tsSignature,
    isEmpty,
    isComplex,
    validate,
    validateEffect,
    resolvePointer,
    listFields,
    visibleState,
    newsState: (raw) => (isEmpty ? {} : newsState(visInit(), visibleState(raw))),
    newsStateText: (raw) => (isEmpty ? undefined : formatNewsState(visInit(), visibleState(raw))),
    bandOf,
    bakePatch,
    setAtPointer,
  }
}

export const recordOutputSchema = (
  compiled: CompiledState,
  catalogs: readonly CatalogLike[] = [],
  isOpen: (when: unknown) => boolean = () => true,
): Schema.Top => {
  const partial = partialJsonSchema(withoutLogicOwned(compiled.spec.schema))
  const resolved = catalogs.length
    ? (resolveCatalogsInJsonSchema(partial, catalogs, isOpen) ?? {
        type: "object",
        properties: {},
        additionalProperties: false,
      })
    : partial
  return Schema.Struct({
    state: Schema.optionalKey(compileJsonSchema(resolved)),
    events: Schema.optionalKey(Schema.Array(Schema.String)),
  })
}

export const applyPatch = (base: Schema.Json, patch: JsonPatch.JsonPatch): Schema.Json =>
  patch.length ? JsonPatch.apply(patch, base) : base

export const mergeDraft = (base: Schema.Json, draft: Schema.Json, compiled?: CompiledState): Schema.Json => {
  const walk = (b: Schema.Json, d: Schema.Json, tokens: readonly string[]): Schema.Json => {
    if (
      b !== null &&
      d !== null &&
      typeof b === "object" &&
      typeof d === "object" &&
      !Array.isArray(b) &&
      !Array.isArray(d)
    ) {
      const out: Record<string, Schema.Json> = { ...(b as Record<string, Schema.Json>) }
      for (const [k, v] of Object.entries(d as Record<string, Schema.Json>)) {
        out[k] = k in out ? walk(out[k], v, [...tokens, k]) : v
      }
      return out
    }
    if (Array.isArray(b) && Array.isArray(d) && compiled) {
      const node = compiled.resolvePointer(tokensToPointer(tokens))
      if (node?.annotations.fold === "append") return [...b, ...d]
    }
    return d
  }
  return walk(base, draft, [])
}
