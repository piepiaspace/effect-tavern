import type { Input } from "./journal.ts"
import { Schema } from "effect"

/** A value's lock: one line, no `{{`. The schema holds it at a boundary, layer.ts again over whatever a row holds. */
export const nameOk = (v: string) => !/[\r\n]|\{\{/.test(v)
export const INVALID_NAME = "a name is one line with no {{"
export const Name = Schema.String.check(Schema.makeFilter((v) => nameOk(v) || INVALID_NAME))
export const Names = Schema.Record(Schema.String, Name)
export type Names = typeof Names.Type

/** Only the active persona can bind this name. Static names maps may not declare it. */
export const USER_NAME = "user"
export const isManagedName = (key: string): boolean => key === USER_NAME

export const HOLE = /\{\{\s*([A-Za-z_]\w*)\s*\}\}/g
/** The holes in a text: deduplicated, in order of appearance. */
export const holes = (text: string): string[] => [...new Set(Array.from(text.matchAll(HOLE), (m) => m[1]))]
/** The holes the table has no value for (own keys only: `{{constructor}}` is a hole like any other). */
export const unfilled = (text: string, names: Names): string[] => holes(text).filter((k) => !Object.hasOwn(names, k))
/** The table with each of `keys` standing for itself: a text expanded through it keeps those holes for the harness. The
 *  harness fills two itself in a hat under tool delivery (#220, #221): `{{tool}}` the delivery tool's name in force,
 *  `{{context}}` the wrapped story context (only in the tool's description, only under wrap); request.ts and preview.ts
 *  `prepareHat` fill them, and there they win over a Names key of the same spelling. */
export const keepHoles = (names: Names, keys: readonly string[]): Names =>
  keys.length ? { ...names, ...Object.fromEntries(keys.map((k) => [k, `{{${k}}}`])) } : names
/** Expand known names once and preserve unknown holes as authored. */
export const expand = (text: string, values?: Readonly<Record<string, string>>): string =>
  values ? text.replace(HOLE, (hole, k: string) => (Object.hasOwn(values, k) ? values[k] : hole)) : text
export const fill = <T extends { readonly text?: string }>(items: readonly T[], names: Names): T[] =>
  items.map((item) => (item.text ? { ...item, text: expand(item.text, names) } : item))
export const lines = (texts: readonly string[], names: Names): string[] => texts.map((text) => expand(text, names))

/** Apply the current names to newly submitted input before it becomes history. */
export const expandInput = (input: Input, names: Names): Input => ({
  ...input,
  text: expand(input.text, names),
  ...(input.note !== undefined && { note: expand(input.note, names) }),
})
