import type { CompiledState, ResolvedNode } from "./state.ts"
import type { StateBand } from "./state-schema.ts"

const unescapeToken = (token: string): string => token.replace(/~1/g, "/").replace(/~0/g, "~")
const escapeToken = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1")

export const pointerToTokens = (path: string): readonly string[] =>
  path === ""
    ? []
    : path.startsWith("/")
      ? path.slice(1).split("/").map(unescapeToken)
      : path.split(".").filter(Boolean)

export const tokensToPointer = (tokens: readonly string[]): string =>
  tokens.length === 0 ? "" : "/" + tokens.map(escapeToken).join("/")

export const normalizePointer = (path: string): string => tokensToPointer(pointerToTokens(path))

export const MISSING = Symbol("missing")

export const stepToken = (cur: unknown, token: string): unknown => {
  if (cur === null || cur === undefined || typeof cur !== "object") return MISSING
  if (Array.isArray(cur)) {
    const idx = Number(token)
    return Number.isInteger(idx) && idx >= 0 && idx < cur.length ? cur[idx] : MISSING
  }
  return Object.hasOwn(cur, token) ? (cur as Record<string, unknown>)[token] : MISSING
}

export const resolvePointer = (doc: unknown, tokens: readonly string[], len = tokens.length): unknown => {
  let cur: unknown = doc
  for (let i = 0; i < len && cur !== MISSING; i++) cur = stepToken(cur, tokens[i])
  return cur
}

export const getAtPointer = (doc: unknown, path: string): unknown => {
  const v = resolvePointer(doc, pointerToTokens(path))
  return v === MISSING ? undefined : v
}

export const hasAtPointer = (doc: unknown, path: string): boolean =>
  resolvePointer(doc, pointerToTokens(path)) !== MISSING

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

export const bandIn = (bands: readonly StateBand[] | undefined, value: unknown): StateBand | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  let active: StateBand | undefined
  for (const band of bands ?? []) if (value >= band.min) active = band
  return active
}

const childAt = (v: unknown, k: string): unknown => {
  const next = stepToken(v, k)
  return next === MISSING ? undefined : next
}

/** The places a field's path names in `value`: itself when it holds no `*`, else each item or key the value fills there. */
export const filled = (pointer: string, value: unknown): string[] => {
  if (!pointer.includes("*")) return [pointer]
  const go = (rest: readonly string[], v: unknown, at: readonly string[]): string[][] => {
    if (!rest.length) return [[...at]]
    const [head, ...tail] = rest
    if (head !== "*") return v === undefined ? [] : go(tail, childAt(v, head), [...at, head])
    const keys = Array.isArray(v) ? v.map((_, i) => String(i)) : v && typeof v === "object" ? Object.keys(v) : []
    return keys.flatMap((k) => go(tail, childAt(v, k), [...at, k]))
  }
  return go(pointerToTokens(pointer), value, []).map(tokensToPointer)
}

const computeFieldMeta = (compiled: CompiledState, state: unknown): Record<string, FieldMeta> => {
  const out: Record<string, FieldMeta> = {}
  for (const field of compiled.listFields())
    for (const pointer of filled(field.pointer, state)) {
      const value = getAtPointer(state, pointer)
      const band = bandIn(field.annotations.bands, value)
      const ratio =
        typeof value === "number" && field.min !== undefined && field.max !== undefined && field.max > field.min
          ? (Math.min(field.max, Math.max(field.min, value)) - field.min) / (field.max - field.min)
          : undefined
      const entry: FieldMeta = {
        label: fieldLabel({ annotations: field.annotations, pointer }),
        ...(field.min !== undefined && { min: field.min }),
        ...(field.max !== undefined && { max: field.max }),
        ...(ratio !== undefined && { ratio }),
        ...(band && { band: band.id, bandLabel: band.label }),
      }
      out[pointer] = out[pointerToTokens(pointer).join(".")] = entry
    }
  return out
}

const fieldMetaCache = new WeakMap<CompiledState, WeakMap<object, Record<string, FieldMeta>>>()

/** Every field's metadata on one state, keyed by its pointer and by its dot path (`meta.好感度.band` in a Cond or a
 *  view, `meta["/好感度"]` in code): a field of every branch, a field under `*` at each place the state fills
 *  (`meta.party.0.hp.band`). One reading for the fold's Conds and the views. */
export const fieldMeta = (compiled: CompiledState, state: unknown): Record<string, FieldMeta> => {
  if (state === null || typeof state !== "object") return computeFieldMeta(compiled, state)
  let byState = fieldMetaCache.get(compiled)
  if (!byState) fieldMetaCache.set(compiled, (byState = new WeakMap()))
  let out = byState.get(state)
  if (!out) byState.set(state, (out = computeFieldMeta(compiled, state)))
  return out
}
