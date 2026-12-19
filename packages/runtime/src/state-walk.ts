// One walk of the state schema, for every reader that asks what holds at a place: the authority guard (state-authority.ts),
// the visibility strip (`visibleState`, `visibleOps`), the pointer resolution a write reads (state.ts `resolvePointer`, on
// the state the write lands on: the branch its value is in) and the fields of a state (`fieldsOf`). A place is
// reached through $ref, a union narrowed to the branch the value there matches, an object's properties or its open keys
// (`additionalProperties`), and an array's items. Where no value fixes a union's branch (a path read on the schema alone,
// a value no branch admits) every branch it could be is walked, so a mark on any of them is seen.
import type { JsonPatch, Schema, SchemaRepresentation } from "effect"
import { selectVisibleUnionBranch } from "./state-representation.ts"
import {
  deref,
  mergeAnnotations,
  pointerToTokens,
  readAnnotations,
  repAnnotations,
  tokensToPointer,
  type StateAnnotations,
} from "./state-schema.ts"

type Rep = SchemaRepresentation.Representation
type Refs = SchemaRepresentation.References
export interface SchemaDoc {
  readonly representation: Rep
  readonly references: Refs
}
/** A type as it holds at a place: never a $ref, a union only when no branch of it could be chosen. */
export interface Shape {
  readonly rep: Rep
  readonly annotations: StateAnnotations
}
/** A place of the state: its path, its type, and what holds there (its property's annotations over its type's). */
export interface Place extends Shape {
  readonly tokens: readonly string[]
  readonly optional: boolean
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
/** Whether a value is of a type's JSON kind: what picks a union's branches when none admits the value whole. */
const kindFits = (rep: Rep, refs: Refs, v: unknown): boolean => {
  const cur = deref(rep, refs)
  switch (cur._tag) {
    case "Objects":
      return isObject(v)
    case "Arrays":
      return Array.isArray(v)
    case "String":
      return typeof v === "string"
    case "Number":
      return typeof v === "number"
    case "Boolean":
      return typeof v === "boolean"
    case "Null":
      return v === null
    case "Literal":
      return cur.literal === v
    case "Enum":
      return cur.enums.some(([, e]) => e === v)
    case "Union":
      return cur.types.some((t) => kindFits(t, refs, v))
    default:
      return true
  }
}

/** The shapes a type stands for at a place holding `value` (`undefined`: no value, the schema alone): through $ref, a
 *  union narrowed to the branch the value matches, else to each branch of its kind; with no value, each branch but null.
 *  A union's own annotations hold over its branch's. */
const shapesOf = (rep: Rep, refs: Refs, value?: unknown): readonly Shape[] => {
  const cur = deref(rep, refs)
  const own = readAnnotations(repAnnotations(cur))
  if (cur._tag !== "Union") return [{ rep: cur, annotations: own }]
  const matched = value === undefined ? undefined : selectVisibleUnionBranch(cur.types, refs, value as Schema.Json)
  const branches = matched
    ? [matched]
    : cur.types.filter((t) => (value === undefined ? deref(t, refs)._tag !== "Null" : kindFits(t, refs, value)))
  if (!branches.length) return [{ rep: cur, annotations: own }]
  return branches.flatMap((b) =>
    shapesOf(b, refs, value).map((s) => ({ rep: s.rep, annotations: mergeAnnotations(own, s.annotations) })),
  )
}

/** One step down from a shape: a property, an open key, an element or an item (`-` is the next one). */
export const childOf = (
  rep: Rep,
  refs: Refs,
  token: string,
): { readonly rep: Rep; readonly annotations: StateAnnotations; readonly optional: boolean } | undefined => {
  if (rep._tag === "Objects") {
    const prop = rep.propertySignatures.find((p) => String(p.name) === token)
    if (prop) return { rep: prop.type, annotations: readAnnotations(prop.annotations), optional: prop.isOptional }
    const open = rep.indexSignatures.find((s) => deref(s.type, refs)._tag !== "Never")
    return open && { rep: open.type, annotations: {}, optional: true }
  }
  if (rep._tag === "Arrays") {
    const i = Number(token)
    const el = Number.isInteger(i) && i >= 0 ? rep.elements[i] : undefined
    if (el) return { rep: el.type, annotations: readAnnotations(el.annotations), optional: el.isOptional }
    return rep.rest[0] && { rep: rep.rest[0], annotations: {}, optional: true }
  }
  return undefined
}

const placesOf = (
  refs: Refs,
  tokens: readonly string[],
  step: { readonly rep: Rep; readonly annotations: StateAnnotations; readonly optional: boolean },
  value?: unknown,
): Place[] =>
  shapesOf(step.rep, refs, value).map((s) => ({
    tokens,
    rep: s.rep,
    annotations: mergeAnnotations(step.annotations, s.annotations),
    optional: step.optional,
  }))

/** Every place `value` fills under `doc`, outermost first, from `from` (the root, else a place a path led to): each
 *  value at each shape it holds. `visit` returns false to stay out of a place's children. */
const walkValue = (
  doc: SchemaDoc,
  value: unknown,
  visit: (place: Place, value: unknown) => boolean | void,
  from?: Place,
): void => {
  const refs = doc.references
  const go = (place: Place, v: unknown) => {
    if (visit(place, v) === false) return
    const entries: [string, unknown][] = Array.isArray(v)
      ? v.map((x, i) => [String(i), x])
      : isObject(v)
        ? Object.entries(v)
        : []
    for (const [token, child] of entries) {
      const step = childOf(place.rep, refs, token)
      if (step) for (const p of placesOf(refs, [...place.tokens, token], step, child)) go(p, child)
    }
  }
  if (from) go(from, value)
  else
    for (const p of placesOf(refs, [], { rep: doc.representation, annotations: {}, optional: false }, value))
      go(p, value)
}

const childValue = (v: unknown, token: string): unknown =>
  Array.isArray(v) ? v[Number(token)] : isObject(v) && Object.hasOwn(v, token) ? v[token] : undefined

/** The token that stands for any item of a list and any value of a map in a field's path (`party.*.hp`). */
export const ANY = "*"

/** The fields of a state, one answer for every reader. A field is a place the walk stops at: anything but an object
 *  with declared properties, whose properties (and any open keys) are its fields in turn; a field takes the group and
 *  the hidden mark of the places it lies under, and an item or a value its list's or map's label when it has none. On the schema alone (`state` not given: the lint, fieldMeta, a
 *  card's field listing) a union is every branch it could hold, null aside, so a nullable object's fields and each
 *  branch's fields are fields at their paths, and a path several branches declare is one field. A list's items and a
 *  map's values have no path of their own: their fields stand under `*` (`party.*.hp`, `trust.*`), and a reader
 *  that needs a place keys such a field by each place a state fills (`filled`). On a value (the Inspector, a turn's
 *  news, the start fields) the fields are those of the branch each value is in, and a list or a map is one field at its
 *  own path, drawn whole; a property the value does not hold is read on the schema alone below it. */
export const fieldsOf = (doc: SchemaDoc, ...at: [] | [state: unknown]): Place[] => {
  const refs = doc.references
  const onValue = at.length > 0
  const out = new Map<string, Place>()
  const go = (place: Place, v: unknown, trail: ReadonlySet<Rep>): void => {
    const r = place.rep
    const props = r._tag === "Objects" ? r.propertySignatures.map((p) => String(p.name)) : []
    const open = r._tag === "Objects" ? r.indexSignatures.some((s) => deref(s.type, refs)._tag !== "Never") : false
    // on a value a list or a map is one field, but the state itself is never a field: its keys and items are
    const whole = onValue && !props.length && place.tokens.length > 0
    const filledKeys = Array.isArray(v) ? v.map((_, i) => String(i)) : isObject(v) ? Object.keys(v) : []
    const tokens: string[] =
      trail.has(r) || whole
        ? []
        : r._tag === "Objects"
          ? [...props, ...(!open ? [] : onValue ? filledKeys.filter((k) => !props.includes(k)) : [ANY])]
          : r._tag === "Arrays"
            ? onValue
              ? filledKeys
              : [...r.elements.map((_, i) => String(i)), ...(r.rest.length ? [ANY] : [])]
            : []
    if (!tokens.length) {
      const key = tokensToPointer(place.tokens)
      if (place.tokens.length && !out.has(key)) out.set(key, place)
      return
    }
    const inherited = { group: place.annotations.group, hidden: place.annotations.hidden }
    const below = new Set(trail).add(r)
    for (const token of tokens) {
      const step = childOf(r, refs, token)
      const child = token === ANY ? undefined : childValue(v, token)
      if (step)
        for (const p of placesOf(refs, [...place.tokens, token], step, child)) {
          const a = p.annotations
          const group = a.group ?? inherited.group
          const hidden = a.hidden || inherited.hidden
          const label = a.label ?? (token === ANY ? place.annotations.label : undefined)
          const marks = { ...(group && { group }), ...(hidden && { hidden }), ...(label && { label }) }
          go({ ...p, annotations: { ...a, ...marks } }, child, below)
        }
    }
  }
  const state = onValue ? at[0] : undefined
  for (const p of placesOf(refs, [], { rep: doc.representation, annotations: {}, optional: false }, state))
    go(p, state, new Set())
  return [...out.values()]
}

/** The places a field's path names in `value`: itself when it holds no `*`, else each item or key the value fills there. */
export const filled = (pointer: string, value: unknown): string[] => {
  if (!pointer.includes(ANY)) return [pointer]
  const go = (rest: readonly string[], v: unknown, at: readonly string[]): string[][] => {
    if (!rest.length) return [[...at]]
    const [head, ...tail] = rest
    if (head !== ANY) return v === undefined ? [] : go(tail, childValue(v, head), [...at, head])
    const keys = Array.isArray(v) ? v.map((_, i) => String(i)) : isObject(v) ? Object.keys(v) : []
    return keys.flatMap((k) => go(tail, childValue(v, k), [...at, k]))
  }
  return go(pointerToTokens(pointer), value, []).map(tokensToPointer)
}

/** The places a path leads to, each with the places it passed through on the way (itself last): read on `state`, a
 *  union on the way is the branch the value there is in; with no state, or where the path runs past what the state
 *  holds, it is every branch that could hold the path. `value`, when given, is what the path's own place holds (an
 *  op's value): its union is the branch that value is in. */
export const placesAt = (
  doc: SchemaDoc,
  tokens: readonly string[],
  state?: unknown,
  value?: unknown,
): (readonly Place[])[] => {
  const refs = doc.references
  const at = (i: number, v: unknown) => (i === tokens.length && value !== undefined ? value : v)
  let v = at(0, state)
  let trails: Place[][] = placesOf(refs, [], { rep: doc.representation, annotations: {}, optional: false }, v).map(
    (p) => [p],
  )
  for (let i = 0; i < tokens.length; i++) {
    v = at(i + 1, childValue(v, tokens[i]))
    trails = trails.flatMap((trail) => {
      const step = childOf(trail.at(-1)!.rep, refs, tokens[i])
      return step ? placesOf(refs, tokens.slice(0, i + 1), step, v).map((p) => [...trail, p]) : []
    })
  }
  return trails
}

/** `value` without what lies at `pointers` (relative to it); an array closes over an item taken out. */
export const omitAt = (value: unknown, pointers: ReadonlySet<string>): unknown => {
  if (!pointers.size) return value
  const go = (v: unknown, at: string): unknown => {
    if (Array.isArray(v))
      return v.flatMap((x, i) => {
        const p = `${at}/${i}`
        return pointers.has(p) ? [] : [go(x, p)]
      })
    if (!isObject(v)) return v
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      const p = `${at}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`
      if (!pointers.has(p)) out[k] = go(x, p)
    }
    return out
  }
  return pointers.has("") ? undefined : go(value, "")
}

/** The pointers (relative to `value`) of the outermost places under `from` where `marked` holds. */
export const markedIn = (
  doc: SchemaDoc,
  value: unknown,
  marked: (a: StateAnnotations) => boolean,
  from?: Place,
): Set<string> => {
  const out = new Set<string>()
  const base = from?.tokens.length ?? 0
  walkValue(
    doc,
    value,
    (p) => {
      if (!marked(p.annotations)) return true
      out.add(tokensToPointer(p.tokens.slice(base)))
      return false
    },
    from,
  )
  return out
}

const hidden = (a: StateAnnotations) => a.hidden === true
/** A state as the player and the narrator see it: every place marked `x-hidden` taken out, the rest kept. */
export const visibleValue = (doc: SchemaDoc, state: Schema.Json): Schema.Json =>
  (omitAt(state, markedIn(doc, state, hidden)) as Schema.Json | undefined) ?? {}

/** A patch as the player and the narrator see it: an op at a hidden place (or under one) dropped, and the hidden places
 *  inside a value written whole taken out of it, its visible siblings kept. The op's own place is the branch its value
 *  is in; a union above it, with no value to choose its branch, hides what any branch hides. */
export const visibleOps = (
  doc: SchemaDoc,
  ops: readonly JsonPatch.JsonPatchOperation[],
): JsonPatch.JsonPatchOperation[] =>
  ops.flatMap((op): JsonPatch.JsonPatchOperation[] => {
    const trails = placesAt(doc, pointerToTokens(op.path), undefined, op.op === "remove" ? undefined : op.value)
    if (trails.some((t) => t.some((p) => hidden(p.annotations)))) return []
    if (op.op === "remove") return [op]
    const inner = new Set(trails.flatMap((t) => [...markedIn(doc, op.value, hidden, t.at(-1))]))
    return inner.size ? [{ ...op, value: omitAt(op.value, inner) as Schema.Json }] : [op]
  })