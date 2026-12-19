// Who writes a value card.logic owns. `"x-authority": "logic"` marks mechanism data card.logic alone writes (its `act`,
// and the `normalize` it runs after record), and the mark's position is its scope. On a container (a nullable object,
// a list, a map, a union) card.logic alone creates, replaces and destroys it. On a leaf inside a container no one
// marked, the container is whoever's may otherwise write it (record, the player): they bring it into being, rewrite it,
// set it to null, leave its union branch, add and remove its items or keys; the leaf lives and dies with it, and while
// it lives its value is card.logic's alone. Who writes is apart from who sees: `"x-hidden"` only keeps a field from the
// player and the narrator.
//
// So a writer other than card.logic never supplies an owned value and never needs to: the harness completes its write.
// An owned place its write brings into being takes the schema's `default`, else stays absent (card.logic's `normalize`
// runs after, on record's); one its write rewrites keeps the value it held. A value it supplies that differs from what
// the harness would put there is refused by name; one that restates it passes. A list's items have no identity: a value
// written whole keeps item i's owned values at i and gives a new item its defaults; an explicit op (the player's add or
// remove) moves an item with its own, never touching them; a value that shortens such a list cannot say which item went
// and is refused (a map keyed by id is the author's tool). A write is stored as it was given and completed again wherever
// it folds (`foldOthers`, derived.ts `foldIn`): what card.logic owns under it is what card.logic last wrote, an act
// landed later on an ancestor included. spec/OwnedLeaf.tla checks the fold.
import { JsonPatch, type Schema } from "effect"
import type { Card } from "./card.ts"
import { canonicalJson } from "./canonical-json.ts"
import type { Diagnostic, LintOptions } from "./lint.ts"
import { logicMarks } from "./partial-json-schema.ts"
import { applyPatch, fieldLabel, StateError, type CompiledState } from "./state.ts"
import {
  deref,
  dottedPath,
  pointerToTokens,
  repAnnotations,
  tokensToPointer,
  type StateAnnotations,
} from "./state-schema.ts"
import { childOf, markedIn, omitAt, placesAt, placesOf, rootStep, type Place, type Step } from "./state-walk.ts"
import { replayPatch } from "./turn-fold.ts"

const owned = (a: StateAnnotations) => a.authority === "logic"
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)
const isObject = (v: unknown): v is Record<string, Schema.Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** The `default` a place's type declares, on the type or the union it is. */
const defaultOf = (step: Step, refs: CompiledState["representation"]["references"]) => {
  for (const rep of [step.rep, deref(step.rep, refs)]) {
    const a = repAnnotations(rep)
    if (a && Object.hasOwn(a, "default")) return { value: a["default"] as Schema.Json }
  }
  return undefined
}

/** Why a write by anyone but card.logic is refused: the owned places it would move, the lists it would shorten. */
interface Refusal {
  readonly moved: Place[]
  readonly shortened: Place[]
}
const label = (p: Place) => fieldLabel({ pointer: tokensToPointer(p.tokens), annotations: p.annotations })
const refused = ({ moved, shortened }: Refusal): StateError | undefined => {
  if (shortened.length)
    return new StateError({
      message: `${shortened.map(label).join(", ")}: a value that shortens or reorders a list whose items hold what card.logic alone writes ("x-authority": "logic") cannot say which item went, as a list's items have no identity; key them by id in a map to remove one`,
      path: tokensToPointer(shortened[0].tokens),
    })
  if (!moved.length) return undefined
  const listed = moved.some((p) => p.tokens.some((t) => /^\d+$/.test(t)))
  return new StateError({
    message: `${moved.map(label).join(", ")}: written by card.logic alone ("x-authority": "logic"); read it, never write it${listed ? " (a list's items have no identity: a value written whole keeps item i's at i)" : ""}`,
    path: tokensToPointer(moved[0].tokens),
  })
}

/** `v`, written at a place whose type `step` names over `old` (what stood there, if anything), completed: each owned
 *  place in it keeps what stood at the same place (the same path, every union on the way in the same branch), else is
 *  what `v` brings (its default when `v` leaves it out of an object it brings into being). A supplied owned value that
 *  differs from that, and a list of owned values cut shorter, go to `refusal`. */
const complete = (
  compiled: CompiledState,
  step: Step,
  tokens: readonly string[],
  old: Schema.Json | undefined,
  v: Schema.Json,
  refusal: Refusal,
): Schema.Json => {
  const doc = compiled.representation
  const refs = doc.references
  const places = placesOf(refs, tokens, step, v)
  if (places.length !== 1) return v
  const place = places[0]
  if (owned(place.annotations)) {
    const want = old !== undefined ? { value: old } : defaultOf(step, refs)
    if (!want || !same(want.value, v)) refusal.moved.push(place)
    return old ?? v
  }
  const kept = old !== undefined && placesOf(refs, tokens, step, old).some((p) => p.rep === place.rep) ? old : undefined
  const rep = place.rep
  const below = (k: string, o: Schema.Json | undefined, x: Schema.Json) => {
    const child = childOf(rep, refs, k)
    return child ? complete(compiled, child, [...tokens, k], o, x, refusal) : x
  }
  if (rep._tag === "Objects" && isObject(v)) {
    const o = isObject(kept) ? kept : undefined
    const out: Record<string, Schema.Json> = {}
    for (const [k, x] of Object.entries(v)) out[k] = below(k, o && Object.hasOwn(o, k) ? o[k] : undefined, x)
    // an owned property the value leaves out: kept where it stood, its default where the value brings its object in
    for (const prop of rep.propertySignatures) {
      const k = String(prop.name)
      const child = childOf(rep, refs, k)
      if (Object.hasOwn(v, k) || !child) continue
      const had = o && Object.hasOwn(o, k) ? o[k] : undefined
      if (!placesOf(refs, [...tokens, k], child, had).some((p) => owned(p.annotations))) continue
      const fill = had !== undefined ? { value: had } : o ? undefined : defaultOf(child, refs)
      if (fill) out[k] = fill.value
    }
    return out
  }
  if (rep._tag === "Arrays" && Array.isArray(v)) {
    const o = Array.isArray(kept) ? kept : undefined
    if (o && v.length < o.length && markedIn(doc, o, owned, place).size) refusal.shortened.push(place)
    return v.map((x, i) => below(String(i), o?.[i], x))
  }
  return v
}

/** Whether a place is an item of a list or a key of a map, not a property or a tuple's element: what its container's
 *  writer adds and removes. */
const isEntry = (parent: Place, token: string): boolean =>
  parent.rep._tag === "Arrays"
    ? Number(token) >= parent.rep.elements.length
    : parent.rep._tag === "Objects" && !parent.rep.propertySignatures.some((p) => String(p.name) === token)

/** One op of a write by anyone but card.logic, landed on `state`: the state it leaves, the op to keep (as given, but
 *  for the owned values it restated, which were never its own: an op that only restates one is not kept) and, for a
 *  value it writes above every owned place, that value completed. `write`: the op is being written now, and a value or a list the rules refuse throws, naming it.
 *  `fold`: a stored op landing again, completed against the state it lands on now; an op at an owned place there is
 *  card.logic's own (its normalize's, in record's patch), as no other writer's is ever kept, and lands as it is unless
 *  it brought into being a place that now stands. Throws when its path is not there. */
export const landOp = (
  compiled: CompiledState,
  state: Schema.Json,
  op: JsonPatch.JsonPatchOperation,
  mode: "write" | "fold",
  needKept = mode === "write",
): { readonly state: Schema.Json; readonly kept?: JsonPatch.JsonPatchOperation; readonly value?: Schema.Json } => {
  const doc = compiled.representation
  const refs = doc.references
  const raw = pointerToTokens(op.path)
  let parent: unknown = state
  let parentFound = true
  for (let i = 0; i < raw.length - 1; i++) {
    if (parent === null || parent === undefined || typeof parent !== "object") {
      parentFound = false
      parent = undefined
      break
    }
    const token = raw[i]
    if (Array.isArray(parent)) {
      const idx = Number(token)
      if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
        parentFound = false
        parent = undefined
        break
      }
      parent = parent[idx]
    } else if (Object.hasOwn(parent, token)) {
      parent = (parent as Record<string, unknown>)[token]
    } else {
      parentFound = false
      parent = undefined
      break
    }
  }
  const last = raw.at(-1)
  const tokens = last === "-" && Array.isArray(parent) ? [...raw.slice(0, -1), String(parent.length)] : raw
  // what the op writes over: what stands at its path, unless it inserts an item there
  let exists = false
  let cur: unknown
  if (raw.length === 0) {
    exists = true
    cur = state
  } else if (parentFound && last !== "-" && parent !== null && parent !== undefined && typeof parent === "object") {
    if (Array.isArray(parent)) {
      const idx = Number(last)
      if (Number.isInteger(idx) && idx >= 0 && idx < parent.length) {
        exists = true
        cur = parent[idx]
      }
    } else if (Object.hasOwn(parent, last!)) {
      exists = true
      cur = (parent as Record<string, unknown>)[last!]
    }
  }
  const old = exists && (op.op !== "add" || isObject(parent)) ? (cur as Schema.Json) : undefined
  const trails = placesAt(doc, tokens, state)
  const trail = trails.find((t) => t.some((p) => owned(p.annotations))) ?? trails[0]
  const mark = trail ? trail.findIndex((p) => owned(p.annotations)) : -1
  const step = !tokens.length ? rootStep(doc) : trail && childOf(trail[tokens.length - 1].rep, refs, tokens.at(-1)!)
  const land = (o: JsonPatch.JsonPatchOperation) => ({ state: applyPatch(state, [o]), kept: op })
  if (mark >= 0) {
    if (op.op !== "remove" && old !== undefined && same(old, op.value)) return { state }
    if (mode === "fold") return op.op === "add" && old !== undefined ? { state } : land(op)
    // an item or a key of a container no one marked: removed freely, added with what coming into being gives it
    const entry = mark > 0 && mark === tokens.length && isEntry(trail[mark - 1], tokens.at(-1)!)
    if (entry && op.op === "remove") return land(op)
    const fresh = entry && op.op === "add" && old === undefined && step ? defaultOf(step, refs) : undefined
    if (fresh && op.op !== "remove" && same(fresh.value, op.value)) return land(op)
    throw refused({ moved: [trail[mark]], shortened: [] })!
  }
  if (op.op === "remove" || !step) return land(op)
  const refusal: Refusal = { moved: [], shortened: [] }
  const value = complete(compiled, step, tokens, old, op.value, refusal)
  const refusedNow = mode === "write" && refused(refusal)
  if (refusedNow) throw refusedNow
  if (!needKept) return { state: applyPatch(state, [{ ...op, value }]), value }
  const own = placesOf(refs, tokens, step, op.value)
  const restated = own.length === 1 ? markedIn(doc, op.value, owned, own[0]) : new Set<string>()
  const kept = restated.size ? { ...op, value: omitAt(op.value, restated) as Schema.Json } : op
  return { state: applyPatch(state, [{ ...op, value }]), kept, value }
}

/** A whole state written by anyone but card.logic over `base` (record's draft merged over it, Code Mode's commit),
 *  completed: what it would move of card.logic's is refused, and what it leaves out filled. */
export const completeDraft = (compiled: CompiledState, base: Schema.Json, draft: Schema.Json): Schema.Json =>
  landOp(compiled, base, { op: "replace", path: "", value: draft }, "write", false).state

const marks = new WeakMap<CompiledState, boolean>()
const MARK = '"x-authority":"logic"'
/** How a stored write by anyone but card.logic (record's patch, a player's setField) lands on the state it folds on: op
 *  by op, each completed there, one whose path is gone passed over (turn-fold.ts `replayPatch`). A state with no owned
 *  place lands it as it is. */
export const foldOthers =
  (compiled: CompiledState) =>
  (state: Schema.Json, patch: readonly JsonPatch.JsonPatchOperation[]): Schema.Json => {
    let any = marks.get(compiled)
    // a mark anywhere in the schema's text (a description quoting one only costs the op-by-op landing)
    if (any === undefined) marks.set(compiled, (any = JSON.stringify(compiled.spec.schema).includes(MARK)))
    if (!any) return replayPatch(state, patch)
    let cur = state
    for (const op of patch) {
      try {
        cur = landOp(compiled, cur, op, "fold").state
      } catch {
        // the op's path is gone: nothing of it stands
      }
    }
    return cur
  }

/** What card.logic changed between `before` and `after` outside every place it owns: a mechanism's data that record and
 *  the player may still write. Deliberate when both are meant to; a card scenario names them (support/scenario.ts). */
export const unmarkedLogicWrites = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): string[] => {
  const free = (s: Schema.Json) => (omitAt(s, markedIn(compiled.representation, s, owned)) ?? null) as Schema.Json
  return [...new Set(JsonPatch.get(free(before), free(after)).map((op) => dottedPath(op.path)))]
}

/** Lint over the marks: a field only card.logic writes, on a card whose logic writes nothing, never moves; one required
 *  with no default in a container another writer brings into being can never be valid there; one in a list's items
 *  meets the list's lack of identity. */
export const authorityLint = (card: Card, compiled: CompiledState, options: LintOptions): Diagnostic[] => {
  const all = logicMarks(compiled.spec.schema)
  const unwritten =
    card.logic && options.logicWrites !== false
      ? []
      : all.map((m) => ({
          rule: "logic-owned-unwritten",
          level: "warn" as const,
          path: `state.schema${m.at}`,
          message: `${m.name || "the state"} is written by card.logic alone ("x-authority": "logic"), and card.logic declares no act or normalize`,
          hint: "write it in card.logic.act, or drop the mark so record can write it",
        }))
  const uncreatable = all
    .filter((m) => m.required && m.creatable && !m.default)
    .map((m) => ({
      rule: "logic-owned-uncreatable",
      level: "error" as const,
      path: `state.schema${m.at}`,
      message: `${m.name} is required and written by card.logic alone ("x-authority": "logic"), with no default: record and the player bring its object into being and cannot give it a value`,
      hint: 'give it a "default", or mark its object "x-authority": "logic" so card.logic alone brings it into being',
    }))
  const listed = all
    .filter((m) => m.inList)
    .map((m) => ({
      rule: "logic-owned-in-list",
      level: "warn" as const,
      path: `state.schema${m.at}`,
      message: `${m.name} is written by card.logic alone inside a list's items, which have no identity: record's draft and Code Mode edit them in place and append, but never remove or reorder one`,
      hint: "key the items by id in a map (additionalProperties) when record must remove one",
    }))
  return [...unwritten, ...uncreatable, ...listed]
}
