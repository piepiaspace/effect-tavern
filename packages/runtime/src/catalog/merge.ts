import type { Schema } from "effect"
import { normalizedAsset } from "../storage.ts"
import type { Change, JsonPointer, TargetKind } from "./receipt.ts"

type Json = Schema.Json
type Maybe = Json | undefined
type RecordValue = { readonly [k: string]: Json }
export type MergeConflictKind = "value" | "delete-modify" | "duplicate-add" | "order"
export interface MergeConflict {
  readonly path: JsonPointer
  readonly kind: MergeConflictKind
  readonly base: Maybe
  readonly ours: Maybe
  readonly theirs: Maybe
}
export type MergeOutcome<T = Json> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly conflicts: readonly MergeConflict[] }

export const pointerOf = (segments: readonly (string | number)[]): string =>
  segments.map((s) => `/${String(s).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")

/** Structural JSON equality matching `canonicalJson`: key-order independent, ignoring own `undefined` properties,
 *  and normalizing non-finite numbers and `undefined` array elements to `null`. */
export function same(a: Maybe, b: Maybe): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const na = typeof a === "number" && !Number.isFinite(a) ? null : a
  const nb = typeof b === "number" && !Number.isFinite(b) ? null : b
  if (na === nb) return true
  if (na === null || nb === null || typeof na !== "object" || typeof nb !== "object") return false
  const aArr = Array.isArray(na)
  if (aArr !== Array.isArray(nb)) return false
  if (aArr) {
    const bx = nb as readonly Maybe[]
    if (na.length !== bx.length) return false
    for (let i = 0; i < na.length; i++) {
      const ai = na[i]
      const bi = bx[i]
      if (!same(ai === undefined ? null : ai, bi === undefined ? null : bi)) return false
    }
    return true
  }
  const ax = na as RecordValue
  const bx = nb as RecordValue
  const aKeys = Object.keys(ax)
  let definedA = 0
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]
    const av = ax[k]
    if (av === undefined) continue
    definedA++
    if (!Object.hasOwn(bx, k)) return false
    const bv = bx[k]
    if (bv === undefined || !same(av, bv)) return false
  }
  const bKeys = Object.keys(bx)
  let definedB = 0
  for (let i = 0; i < bKeys.length; i++) {
    if (bx[bKeys[i]] !== undefined && ++definedB > definedA) return false
  }
  return definedA === definedB
}
const object = (v: Maybe): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v)
/** A model a setting names (ids.ts `Pair`): two fields that are one value, since half of one with half of another names
 *  a model nobody picked. */
const pair = (v: Maybe) =>
  object(v) && Object.keys(v).length === 2 && typeof v["provider"] === "string" && typeof v["model"] === "string"
/** An object edited field by field. */
const fields = (v: Maybe): v is RecordValue => object(v) && !pair(v)
const field = (v: RecordValue, k: string) => (Object.hasOwn(v, k) ? v[k] : undefined)
const keyed = (v: Maybe) => {
  if (!Array.isArray(v)) return
  const byId = new Map<string, Json>()
  for (const item of v) {
    if (!object(item) || typeof item["id"] !== "string" || byId.has(item["id"])) return
    byId.set(item["id"], item)
  }
  return byId
}
const keys = (...lists: Iterable<string>[]) => [...new Set(lists.flatMap((l) => [...l]))]

/** What changed, for a person to read: entries by their id, a reorder as one change of the shared id sequence. Content
 *  edits and removals replay through `putAll`. An insertion or a reorder does not: its place is not in the path. */
export function diffValues(before: Maybe, after: Maybe, at: (string | number)[] = []): Change[] {
  if (same(before, after)) return []
  if (fields(before) && fields(after))
    return keys(Object.keys(before), Object.keys(after)).flatMap((k) =>
      diffValues(field(before, k), field(after, k), [...at, k]),
    )
  const a = keyed(before),
    b = keyed(after)
  if (a && b) {
    const changes = keys(a.keys(), b.keys()).flatMap((id) => diffValues(a.get(id), b.get(id), [...at, id]))
    const x = [...a.keys()].filter((id) => b.has(id)),
      y = [...b.keys()].filter((id) => a.has(id))
    if (!same(x, y)) changes.push({ path: pointerOf(at), before: x, after: y })
    return changes
  }
  return [{ path: pointerOf(at), ...(before !== undefined && { before }), ...(after !== undefined && { after }) }]
}

// For each surviving pair keep the base order unless either side reversed it. The resulting
// tournament has a unique topological order iff its indegrees are distinct (0..n-1).
function retained(base: string[], left: string[], right: string[]) {
  if (same(left, right) || same(base, right)) return left
  if (same(base, left)) return right
  const ranks = (ids: string[]) => new Map(ids.map((id, i) => [id, i]))
  const x = ranks(left),
    y = ranks(right),
    degree = base.map(() => 0)
  for (const [i, a] of base.entries())
    for (let j = i + 1; j < base.length; j++) {
      const b = base[j]
      degree[x.get(a)! > x.get(b)! || y.get(a)! > y.get(b)! ? i : j]++
    }
  if (new Set(degree).size !== base.length) return
  const order: string[] = []
  base.forEach((id, i) => {
    order[degree[i]] = id
  })
  return order
}

/** Add the adjacent constraints of insertions to the retained chain. Independent additions in
 * the same gap are the only simultaneous candidates. A cycle means no order preserves both edits. */
function ordered(
  base: Map<string, Json>,
  ours: Map<string, Json>,
  theirs: Map<string, Json>,
  items: Map<string, Json>,
) {
  const live = (m: Map<string, Json>) => [...m.keys()].filter((id) => items.has(id))
  const x = live(ours),
    y = live(theirs)
  const chain = retained(
    live(base),
    x.filter((id) => base.has(id)),
    y.filter((id) => base.has(id)),
  )
  if (!chain || chain.length === items.size) return chain
  const graph = new Map([...items.keys()].map((id) => [id, { degree: 0, next: new Set<string>() }]))
  for (const seq of [chain, x, y])
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1],
        b = seq[i]
      if (seq !== chain && base.has(a) && base.has(b)) continue
      const edges = graph.get(a)!.next
      if (!edges.has(b)) {
        edges.add(b)
        graph.get(b)!.degree++
      }
    }
  const ready = [...graph.keys()].filter((id) => !graph.get(id)!.degree),
    out: string[] = []
  while (ready.length) {
    const id = ready.sort().shift()!
    out.push(id)
    for (const next of graph.get(id)!.next) if (--graph.get(next)!.degree === 0) ready.push(next)
  }
  return out.length === items.size ? out : undefined
}

export function threeWayMerge(base: Json, ours: Json, theirs: Json): MergeOutcome {
  const conflicts: MergeConflict[] = []
  function visit(b: Maybe, x: Maybe, y: Maybe, path: string[], entry = false): Maybe {
    if (same(x, y) || same(b, y)) return x
    if (same(b, x)) return y
    const conflict = (kind: MergeConflictKind) => {
      conflicts.push({ path: pointerOf(path), kind, base: b, ours: x, theirs: y })
      return undefined
    }
    if (x === undefined || y === undefined) return conflict("delete-modify")
    if (entry && b === undefined) return conflict("duplicate-add")
    if ((b === undefined || fields(b)) && fields(x) && fields(y)) {
      const original = b ?? {}
      const merged = new Map<string, Json>()
      for (const k of keys(Object.keys(original), Object.keys(x), Object.keys(y))) {
        const value = visit(field(original, k), field(x, k), field(y, k), [...path, k])
        if (value !== undefined) merged.set(k, value)
      }
      return Object.fromEntries(merged)
    }
    const a = keyed(b === undefined ? [] : b),
      l = keyed(x),
      r = keyed(y)
    if (!a || !l || !r) return conflict("value")
    const items = new Map<string, Json>()
    for (const id of keys(a.keys(), l.keys(), r.keys())) {
      const item = visit(a.get(id), l.get(id), r.get(id), [...path, id], true)
      if (item !== undefined) items.set(id, item)
    }
    const order = ordered(a, l, r, items)
    return order ? order.map((id) => items.get(id)!) : conflict("order")
  }
  const value = visit(base, ours, theirs, [])
  return conflicts.length ? { ok: false, conflicts } : { ok: true, value: value! }
}

// ── A role's settings ───────────────────────────────────────────────────────────────────────────────────────────────

/** The maps of a role's settings that are there only while something is in them. */
const SPARSE = ["works", "packs", "knowledge"] as const
/** Role values with every map any of them has opened in all: a map one side has not got is an empty one, so setting the
 *  first work and setting the second are two edits, never one side's making of `works` against the other's of it. */
const opened = <const T extends readonly Maybe[]>(...values: T): { readonly [K in keyof T]: Json } => {
  const roles = values.map((v): RecordValue => (object(v) ? v : {}))
  const mapIn = (role: RecordValue, name: string): RecordValue => {
    const held = field(role, name)
    return object(held) ? held : {}
  }
  const works = keys(...roles.map((role) => Object.keys(mapIn(role, "works"))))
  return roles.map((role) => ({
    ...role,
    ...Object.fromEntries(SPARSE.map((name) => [name, mapIn(role, name)])),
    works: Object.fromEntries(works.map((work) => [work, field(mapIn(role, "works"), work) ?? {}])),
  })) as { readonly [K in keyof T]: Json }
}

/** `diffValues` of a target: a role's by the work and the switch each change is of, whichever map it was the first in. */
export const diffTarget = (kind: TargetKind, before: Maybe, after: Maybe): Change[] =>
  kind === "agent" && before !== undefined && after !== undefined
    ? diffValues(...opened(before, after))
    : diffValues(before, after)

/** `threeWayMerge` of a target, a role's settings back in the shape they are stored. */
export const mergeTarget = (kind: TargetKind, base: Json, ours: Json, theirs: Json): MergeOutcome => {
  if (kind !== "agent") return threeWayMerge(base, ours, theirs)
  const merged = threeWayMerge(...opened(base, ours, theirs))
  return merged.ok ? { ok: true, value: normalizedAsset("agent", merged.value) } : merged
}
