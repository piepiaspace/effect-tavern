import type { Schema } from "effect"
import { canonicalJson } from "../canonical-json.ts"
import type { Change, JsonPointer } from "./receipt.ts"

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
  | { readonly ok: true; readonly value: T; readonly touchedPaths: readonly JsonPointer[] }
  | { readonly ok: false; readonly conflicts: readonly MergeConflict[] }

export const pointerOf = (segments: readonly (string | number)[]): string =>
  segments.map((s) => `/${String(s).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")

const same = (a: Maybe, b: Maybe) =>
  a === b || (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b))
const object = (v: Maybe): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v)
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

/** Changes are for display, never replayed as a patch. A reorder is one change of the shared id sequence. */
export function diffValues(before: Maybe, after: Maybe, at: (string | number)[] = []): Change[] {
  if (same(before, after)) return []
  if (object(before) && object(after))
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
    if (path.length === 1 && path[0] === "logic") return conflict("value")
    if ((b === undefined || object(b)) && object(x) && object(y)) {
      const original = b ?? {}
      const fields = new Map<string, Json>()
      for (const k of keys(Object.keys(original), Object.keys(x), Object.keys(y))) {
        const value = visit(field(original, k), field(x, k), field(y, k), [...path, k])
        if (value !== undefined) fields.set(k, value)
      }
      return Object.fromEntries(fields)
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
  if (conflicts.length) return { ok: false, conflicts }
  return { ok: true, value: value!, touchedPaths: diffValues(base, value).map((c) => c.path) }
}
