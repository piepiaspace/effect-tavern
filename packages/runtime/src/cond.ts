// Closed declarative predicate tree over unified state paths (JSON Pointer or unambiguous dot-path).
// Evaluable, GUI-able, statically checkable against CompiledState, and decodable via Effect Schema.
import { Schema } from "effect"
import { getAtPointer, hasAtPointer, parseScopePath, pointerToTokens, readScopePath, tokensToPointer } from "./state.ts"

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
    is: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
  }),
  Schema.Struct({ path: Schema.String, op: Schema.Literals(["lt", "lte", "gt", "gte"]), value: Schema.Finite }),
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
  const parsed = parseScopePath(path)
  return parsed.namespace === "state" && !["state", "fields"].includes(pointerToTokens(path)[0] ?? "")
    ? undefined
    : parsed.namespace
}

/** Resolves a JSON Pointer (`/a/b`, `/derived/x`, `/lore/id/floor`) or dot-path (`a.b`, `derived.x`) against a state context. */
export const lookup = (s: State, path: string): unknown => {
  const tokens = pointerToTokens(path)
  if (!tokens.length) return s.state ?? s
  const parsed = readScopePath(s, path)
  if (parsed !== undefined) return parsed
  const first = tokens[0]
  if (first === "state" || first === "fields") return undefined
  if (first === "derived" || first === "lore" || first === "meta") return undefined
  const root = s.state !== undefined && typeof s.state === "object" && s.state !== null ? s.state : s
  if (!path.startsWith("/") && typeof root === "object" && root !== null && Object.hasOwn(root, path))
    return (root as Record<string, unknown>)[path]
  const pointer = tokensToPointer(tokens)
  return hasAtPointer(root, pointer) ? getAtPointer(root, pointer) : undefined
}

/** `{ any: [] }`: the card's way of saying "not in play". */
export const isNever = (c: Cond): boolean => "any" in c && c.any.length === 0

export const holds = (c: Cond, s: State, events: readonly string[] = []): boolean => {
  if ("all" in c) return c.all.every((x) => holds(x, s, events))
  if ("any" in c) return c.any.some((x) => holds(x, s, events))
  if ("not" in c) return !holds(c.not, s, events)
  if ("event" in c) return events.includes(c.event)
  if ("band" in c) {
    const tokens = pointerToTokens(c.path)
    const field = tokens[0] === "state" ? tokens.slice(1) : tokens
    const band = readScopePath(s, tokensToPointer(["meta", ...field, "band"]))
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
