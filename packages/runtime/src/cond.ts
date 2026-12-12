// Closed declarative predicate tree over unified state paths (JSON Pointer or unambiguous dot-path).
// Evaluable, GUI-able, statically checkable against CompiledState, and decodable via Effect Schema.
import { Schema } from "effect"
import { getAtPointer, hasAtPointer, normalizePointer, pointerToTokens, tokensToPointer } from "./state.ts"

export type Cond =
  | { readonly path: string; readonly is: string | number | boolean | null }
  | { readonly path: string; readonly op: "lt" | "lte" | "gt" | "gte"; readonly value: number }
  | { readonly path: string; readonly band: string | readonly string[] }
  | { readonly all: readonly Cond[] }
  | { readonly any: readonly Cond[] }
  | { readonly not: Cond }
  | { readonly event: string }

const Sub = Schema.suspend((): Schema.Codec<Cond> => Cond)
export const Cond: Schema.Codec<Cond> = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    is: Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
  }),
  Schema.Struct({ path: Schema.String, op: Schema.Literals(["lt", "lte", "gt", "gte"]), value: Schema.Number }),
  Schema.Struct({ path: Schema.String, band: Schema.Union([Schema.String, Schema.Array(Schema.String)]) }),
  Schema.Struct({ all: Schema.Array(Sub) }),
  Schema.Struct({ any: Schema.Array(Sub) }),
  Schema.Struct({ not: Sub }),
  Schema.Struct({ event: Schema.String }),
])

export type State = Record<string, unknown>

/**
 * Context namespaces available to Cond and state interpolation:
 * - `state` (or root `/...`): the unified card state tree
 * - `derived` (or `/derived/...`): outputs of `card.logic.derive(state)`
 * - `lore` (or `/lore/...`): lore gate floors (`{ floor, shown, since }`)
 * - `meta`: band metadata keyed by canonical JSON Pointer (e.g. `meta["/day"].band`)
 */
export const stateNamespaces = ["state", "lore", "meta", "derived"] as const

export const namespaceOf = (path: string): (typeof stateNamespaces)[number] | undefined => {
  const first = pointerToTokens(path)[0]
  return (stateNamespaces as readonly string[]).includes(first ?? "")
    ? (first as (typeof stateNamespaces)[number])
    : undefined
}

/** Resolves a JSON Pointer (`/a/b`, `/derived/x`, `/lore/id/floor`) or dot-path (`a.b`, `derived.x`) against a state context. */
export const lookup = (s: State, path: string): unknown => {
  const tokens = pointerToTokens(path)
  if (!tokens.length) return s.state ?? s
  const [head, ...rest] = tokens

  if (head === "derived" || head === "lore" || head === "meta") {
    const bucket = s[head]
    if (bucket === undefined) return undefined
    if (!rest.length) return bucket
    const joined = rest.join(".")
    if (!path.startsWith("/") && bucket && typeof bucket === "object" && Object.hasOwn(bucket, joined)) {
      return (bucket as Record<string, unknown>)[joined]
    }
    if (head === "meta" && bucket && typeof bucket === "object") {
      const fields = Object.keys(bucket as Record<string, unknown>)
        .map((key) => ({ key, dot: key.startsWith("/") ? pointerToTokens(key).join(".") : key }))
        .filter(({ dot }) => rest.join(".") === dot || rest.join(".").startsWith(dot + "."))
        .sort((a, b) => b.dot.length - a.dot.length)
      const field = fields[0]
      if (field) {
        const entry = (bucket as Record<string, unknown>)[field.key]
        const tail = rest.slice(field.dot.split(".").length)
        return tail.length ? getAtPointer(entry, tokensToPointer(tail)) : entry
      }
    }
    return getAtPointer(bucket, tokensToPointer(rest))
  }
  if (head === "state" && s.state && typeof s.state === "object") {
    return rest.length ? getAtPointer(s.state, tokensToPointer(rest)) : s.state
  }

  const root = s.state !== undefined && typeof s.state === "object" && s.state !== null ? s.state : s
  if (!path.startsWith("/") && typeof root === "object" && root !== null && Object.hasOwn(root, path)) {
    return (root as Record<string, unknown>)[path]
  }
  const ptr = tokensToPointer(tokens)
  return hasAtPointer(root, ptr) ? getAtPointer(root, ptr) : undefined
}

export const holds = (c: Cond, s: State, events: readonly string[] = []): boolean => {
  if ("all" in c) return c.all.every((x) => holds(x, s, events))
  if ("any" in c) return c.any.some((x) => holds(x, s, events))
  if ("not" in c) return !holds(c.not, s, events)
  if ("event" in c) return events.includes(c.event)
  if ("band" in c) {
    const statePath = c.path.replace(/^state\./, "").replace(/^\/state(?=\/|$)/, "")
    const ptr = normalizePointer(statePath)
    const meta = s.meta as Record<string, { band?: string }> | undefined
    const band = meta?.[ptr]?.band ?? meta?.[c.path]?.band
    return typeof band === "string" && (typeof c.band === "string" ? c.band === band : c.band.includes(band))
  }
  const v = lookup(s, c.path)
  if ("is" in c) return v === c.is
  if (v === undefined || v === null) return false
  if (typeof v !== "number") throw new Error(`${c.path} is not a number`)
  return c.op === "lt" ? v < c.value : c.op === "lte" ? v <= c.value : c.op === "gt" ? v > c.value : v >= c.value
}

export const needsContext = (c: Cond): boolean =>
  "all" in c
    ? c.all.some(needsContext)
    : "any" in c
      ? c.any.some(needsContext)
      : "not" in c
        ? needsContext(c.not)
        : "band" in c ||
          ("path" in c &&
            (namespaceOf(c.path) === "lore" || namespaceOf(c.path) === "derived" || namespaceOf(c.path) === "meta"))

/** State paths a condition depends on: a fragment without `when` renders independently of state. */
export const reads = (c: Cond): string[] =>
  "all" in c
    ? c.all.flatMap(reads)
    : "any" in c
      ? c.any.flatMap(reads)
      : "not" in c
        ? reads(c.not)
        : "event" in c
          ? []
          : [c.path]

/** State interpolation: supports `{{/path/to/field}}` and `{{state.x}}` / `{{derived.x}}` / `{{lore.id.floor}}`. */
export const STATE_HOLE = new RegExp(
  String.raw`\{\{\s*(/[^{}\s]+|(?:${stateNamespaces.join("|")})\.[^{}\s]+)\s*\}\}`,
  "g",
)

export const expandState = (text: string, state: State): string =>
  text.replace(STATE_HOLE, (_, path: string) => {
    const value = lookup(state, path)
    return value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)
  })
