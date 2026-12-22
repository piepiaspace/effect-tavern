import { Effect, JsonPatch, JsonSchema, Schema, SchemaIssue, SchemaRepresentation } from "effect"
import { withoutLogicOwned } from "./partial-json-schema.ts"
import { renderTsSignature, schemaOf } from "./state-representation.ts"
import { childOf, diffValue, fieldsOf, hasHidden, placesAt, visibleValue, type Place } from "./state-walk.ts"
import { bandIn } from "./state-meta.ts"
import {
  catalogCacheKey,
  classify,
  compileJsonSchema,
  deref,
  hasAtPointer,
  mergeAnnotations,
  normalizePointer,
  partialJsonSchema,
  pointerToTokens,
  readAnnotations,
  referencedCatalogIds,
  repAnnotations,
  resolveCatalogsInJsonSchema,
  tokensToPointer,
  type CatalogLike,
  type FieldKind,
  type StateAnnotations,
  type StateBand,
} from "./state-schema.ts"
import { newsState, newsStateText as formatNewsState } from "./state-news.ts"
export { fieldLabel, fieldMeta, type FieldMeta } from "./state-meta.ts"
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

// An unconstrained JSON schema ({}) is treated as a string by some tool adapters.
export const StateValue = /* @__PURE__ */ Schema.Union([
  Schema.JsonObject,
  Schema.Array(Schema.Json),
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
])

export const StateSpec = Schema.Struct({ schema: Schema.Record(Schema.String, Schema.Unknown), initial: Schema.Json })
export type StateSpec = typeof StateSpec.Type
export const CardLogic = Schema.Union([Schema.String, Schema.Struct({ source: Schema.String })])
export type CardLogic = typeof CardLogic.Type
export const cardLogicSource = (logic: CardLogic): string => (typeof logic === "string" ? logic : logic.source)
export class StateError extends Schema.TaggedError<StateError>()("tavern/StateError", {
  message: Schema.String,
  path: Schema.optionalKey(Schema.String),
}) {}

/** A value the state's shape refuses, as the place it is about: a JSON Pointer under `at` leading the message
 *  (`/coins: Expected a value less than or equal to 9`), in `path` too. A decode stops at its first issue. */
const misfit = (cause: unknown, at = ""): StateError => {
  const issue = Schema.isSchemaError(cause)
    ? SchemaIssue.makeFormatterStandardSchemaV1()(cause.issue).issues[0]
    : undefined
  const path = at + tokensToPointer((issue?.path ?? []).map(String))
  const said = !issue
    ? cause instanceof Error
      ? cause.message
      : String(cause)
    : issue.message === "Expected no excess property"
      ? "not a field of the state's shape"
      : issue.message
  return new StateError({ message: path ? `${path}: ${said}` : said, ...(path && { path }) })
}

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
  readonly validate: (value: unknown) => Schema.Json
  readonly jsonSchema: () => JsonSchema.Document<"draft-2020-12">
}

export interface CompiledState {
  readonly spec: StateSpec
  readonly jsonSchema: JsonSchema.Document<"draft-2020-12">
  readonly codec: Schema.Top
  readonly representation: SchemaRepresentation.Document
  readonly initial: Schema.Json
  readonly tsSignature: string
  readonly isEmpty: boolean
  readonly validate: (value: unknown) => Schema.Json
  readonly validateEffect: (value: unknown) => Effect.Effect<Schema.Json, StateError>
  /** The place a path names, read on `state` when given (the branch each union on the way holds there; state-walk.ts). */
  readonly resolvePointer: (path: string, state?: Schema.Json) => ResolvedNode | undefined
  /** The schema's fields, every branch's, a list's items and a map's values under `*` (state-walk.ts `fieldsOf`). */
  readonly listFields: () => readonly ResolvedNode[]
  /** The fields a state shows: the branch each value is in, a list or a map whole (state-walk.ts `fieldsOf`). */
  readonly fieldsAt: (state: unknown) => readonly ResolvedNode[]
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

export const EMPTY_STATE_SPEC: StateSpec = {
  schema: { type: "object", properties: {}, additionalProperties: false },
  initial: {},
}

/** The state's shape compiled, its initial value checked against it (a misfit throws); `initialChecked` false takes
 *  the initial value as given, so the card gate can go on reading a card whose start does not fit (author.ts). */
export const compileState = (spec: StateSpec = EMPTY_STATE_SPEC, initialChecked = true): CompiledState => {
  // a Cond or a view reads these heads as their own namespaces (cond.ts `lookup`): a state key there would be shadowed
  const props = (spec.schema as { properties?: Record<string, unknown> }).properties ?? {}
  for (const key of ["state", "derived", "lore", "meta"])
    if (Object.hasOwn(props, key)) throw new StateError({ message: `/${key}: reserved state key`, path: `/${key}` })
  const jsonSchema = JsonSchema.fromSchemaDraft2020_12(spec.schema)
  const codec = SchemaRepresentation.fromJsonSchemaDocument(jsonSchema, {
    // closing after composition is required to preserve allOf semantics.
    // @effect-diagnostics-next-line experimentalApiUsage:off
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
      throw misfit(cause)
    }
  }
  const validateEffect = (value: unknown): Effect.Effect<Schema.Json, StateError> =>
    Effect.try({
      try: () => validate(value),
      catch: (e) =>
        e instanceof StateError ? e : new StateError({ message: e instanceof Error ? e.message : String(e) }),
    })

  const initial = !initialChecked
    ? spec.initial
    : (() => {
        try {
          return validate(spec.initial)
        } catch (e) {
          const { message, path } = e as StateError
          throw new StateError({ message: path ? `initial ${message}` : `initial: ${message}`, ...(path && { path }) })
        }
      })()
  const tsSignature = renderTsSignature(representation.representation, representation.references)

  const rootRep = deref(representation.representation, representation.references)
  // a closed object (`additionalProperties: false`) carries an index signature of Never: it admits no key
  const openKeys =
    rootRep._tag === "Objects"
      ? rootRep.indexSignatures.filter((s) => deref(s.type, representation.references)._tag !== "Never")
      : []
  const isEmpty = rootRep._tag === "Objects" && rootRep.propertySignatures.length === 0 && openKeys.length === 0

  // A path read on a state goes through the branch each union on the way holds there (state-walk.ts): a write resolves
  // on the state it lands on. Read on the schema alone, a place several branches hold stands for what any of them
  // declares there. Either way the place's own type is whole: a write may switch the branch of the union it replaces.
  const refs = representation.references
  const bySchema = new Map<string, ResolvedNode | undefined>()
  const byTrail = new Map<string, ResolvedNode>()
  const ids = new WeakMap<object, number>()
  let next = 0
  const idOf = (o: object) => {
    let id = ids.get(o)
    if (id === undefined) ids.set(o, (id = ++next))
    return id
  }
  const resolveAt = (key: string, state: Schema.Json | undefined): ResolvedNode | undefined => {
    const tokens = pointerToTokens(key)
    const ends = tokens.length
      ? placesAt(representation, tokens.slice(0, -1), state).flatMap((trail) => {
          const step = childOf(trail.at(-1)!.rep, refs, tokens.at(-1)!)
          return step ? [{ trail, step }] : []
        })
      : [{ trail: [], step: { rep: representation.representation, annotations: {}, optional: false } }]
    if (!ends.length) return undefined
    const id = `${key}|${ends.flatMap((e) => [...e.trail.map((p) => p.rep), e.step.rep].map(idOf)).join(",")}`
    const hit = byTrail.get(id)
    if (hit) return hit
    const types = [...new Set(ends.map((e) => deref(e.step.rep, refs)))]
    const target: SchemaRepresentation.Representation =
      types.length === 1 ? types[0] : { _tag: "Union", types, checks: [] }
    const own = readAnnotations(repAnnotations(types[0]))
    const hidden =
      own.hidden === true ||
      ends.some((e) => e.step.annotations.hidden === true || e.trail.some((p) => p.annotations.hidden === true))
    const info = classify(target, refs)
    const pointer = tokensToPointer(tokens)
    let decode: ((v: unknown, o: { onExcessProperty: "error" }) => Schema.Json) | undefined
    let projected: JsonSchema.Document<"draft-2020-12"> | undefined
    const node: ResolvedNode = {
      pointer,
      rep: target,
      annotations: { ...mergeAnnotations(ends[0].step.annotations, own), ...(hidden ? { hidden: true } : {}) },
      kind: info.kind,
      nullable: info.nullable,
      optional: ends.some((e) => e.step.optional),
      ...(info.enumValues ? { enumValues: info.enumValues } : {}),
      ...(info.min !== undefined ? { min: info.min } : {}),
      ...(info.max !== undefined ? { max: info.max } : {}),
      validate: (v) => {
        try {
          return (decode ??= Schema.decodeUnknownSync(schemaOf(target, refs).schema as Schema.Codec<Schema.Json>))(v, {
            onExcessProperty: "error",
          })
        } catch (cause) {
          throw misfit(cause, pointer)
        }
      },
      jsonSchema: () =>
        (projected ??= SchemaRepresentation.toJsonSchemaDocument(
          { representation: target, references: refs },
          { includeAnnotationKey: (key) => key.startsWith("x-") },
        )),
    }
    byTrail.set(id, node)
    return node
  }
  const resolvePointer = (path: string, state?: Schema.Json): ResolvedNode | undefined => {
    const key = normalizePointer(path)
    if (state !== undefined) return resolveAt(key, state)
    if (!bySchema.has(key)) bySchema.set(key, resolveAt(key, undefined))
    return bySchema.get(key)
  }

  // A field is its path read on the schema alone (a variant's tag offers every branch's), with the group, hidden mark
  // and label its walk inherited: on a state the walk picks which fields there are, not what each one declares.
  const fieldNode = (p: Place): ResolvedNode[] => {
    const node = resolvePointer(tokensToPointer(p.tokens))
    if (!node) return []
    const { group, hidden, label } = p.annotations
    const marks = { ...(group && { group }), ...(hidden && { hidden }), ...(label && { label }) }
    return [{ ...node, annotations: { ...node.annotations, ...marks } }]
  }
  let cachedFields: readonly ResolvedNode[] | undefined
  const listFields = (): readonly ResolvedNode[] => (cachedFields ??= fieldsOf(representation).flatMap(fieldNode))
  const fieldsAt = (state: unknown): readonly ResolvedNode[] => fieldsOf(representation, state).flatMap(fieldNode)

  const visibleCache = hasHidden(representation) ? new WeakMap<object, Schema.Json>() : undefined
  const visibleState = (state: Schema.Json): Schema.Json => {
    if (!visibleCache) return state ?? {}
    if (state !== null && typeof state === "object") {
      const hit = visibleCache.get(state)
      if (hit !== undefined) return hit
      const out = visibleValue(representation, state)
      visibleCache.set(state, out)
      return out
    }
    return visibleValue(representation, state)
  }

  const bandOf = (path: string, value: unknown): StateBand | undefined =>
    bandIn(resolvePointer(path)?.annotations.bands, value)

  const bakePatch = (
    base: Schema.Json,
    draft: Schema.Json,
    fn?: (next: Schema.Json, prev: Schema.Json) => Schema.Json,
  ): JsonPatch.JsonPatch => {
    const valid = validate(fn ? fn(structuredClone(draft), base) : draft)
    return diffValue(representation, base, valid)
  }

  const setAtPointer = (doc: Schema.Json, path: string, value: Schema.Json): JsonPatch.JsonPatch => {
    const pointer = normalizePointer(path)
    const node = resolvePointer(pointer, doc)
    if (!node) throw new StateError({ message: `unknown state path: ${pointer}`, path: pointer })
    const validValue = node.validate(value)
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
    validate,
    validateEffect,
    resolvePointer,
    listFields,
    fieldsAt,
    visibleState,
    newsState: (raw) => (isEmpty ? {} : newsState(visInit(), visibleState(raw))),
    newsStateText: (raw) => (isEmpty ? undefined : formatNewsState(visInit(), visibleState(raw))),
    bandOf,
    bakePatch,
    setAtPointer,
  }
}

const MAX_RECORD_SCHEMA_VARIANTS = 64
interface RecordSchemaCache {
  readonly partial: Record<string, unknown>
  readonly refIds: readonly string[]
  readonly variants: Map<string, Schema.Top>
}
const recordSchemaCaches = new WeakMap<CompiledState, RecordSchemaCache>()

export const recordOutputSchema = (
  compiled: CompiledState,
  catalogs: readonly CatalogLike[] = [],
  isOpen: (when: unknown) => boolean = () => true,
): Schema.Top => {
  let entry = recordSchemaCaches.get(compiled)
  if (!entry) {
    const partial = partialJsonSchema(withoutLogicOwned(compiled.spec.schema))
    entry = { partial, refIds: referencedCatalogIds(partial), variants: new Map() }
    recordSchemaCaches.set(compiled, entry)
  }
  const key = catalogCacheKey(entry.refIds, catalogs, isOpen)
  const hit = entry.variants.get(key)
  if (hit) return hit
  const resolved =
    catalogs.length && entry.refIds.length
      ? (resolveCatalogsInJsonSchema(entry.partial, catalogs, isOpen) ?? {
          type: "object",
          properties: {},
          additionalProperties: false,
        })
      : entry.partial
  const out = Schema.Struct({
    state: Schema.optionalKey(compileJsonSchema(resolved)),
    events: Schema.optionalKey(Schema.Array(Schema.String)),
  })
  if (entry.variants.size >= MAX_RECORD_SCHEMA_VARIANTS) {
    const oldest = entry.variants.keys().next().value
    if (oldest !== undefined) entry.variants.delete(oldest)
  }
  entry.variants.set(key, out)
  return out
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
      const node = compiled.resolvePointer(tokensToPointer(tokens), base)
      if (node?.annotations.fold === "append") return [...b, ...d]
    }
    return d
  }
  return walk(base, draft, [])
}
