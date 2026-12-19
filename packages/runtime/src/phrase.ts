// Declared rules as phrases: a condition or patch op in the words a player reads on the card page.
import type { JsonPatch } from "effect"
import type { Cond } from "./cond.ts"
import { fieldLabel, parseScopePath, type CompiledState } from "./state.ts"

export type Label = (path: string) => string

/** A state path in the words of the field it names (a list's item or a map's key too: its `x-label`, else the path). */
export const labels =
  (compiled: CompiledState): Label =>
  (p) => {
    const parsed = parseScopePath(p)
    const node = parsed.namespace === "state" ? compiled.resolvePointer(parsed.pointer) : undefined
    return node ? fieldLabel(node) : p
  }

const OP = { lt: "<", lte: "≤", gt: ">", gte: "≥" } as const
const scalar = (v: unknown) =>
  typeof v === "boolean" ? (v ? "yes" : "no") : typeof v === "string" ? v : JSON.stringify(v)

export const cond = (c: Cond, by: Label, nested = false): string => {
  if ("all" in c || "any" in c) {
    const [list, word] = "all" in c ? [c.all, " and "] : [c.any, " or "]
    if (list.length === 0) return "all" in c ? "always" : "never"
    const s = list.map((x) => cond(x, by, true)).join(word)
    return nested && list.length > 1 ? `(${s})` : s
  }
  if ("not" in c) return `not ${cond(c.not, by, true)}`
  if ("event" in c) return `on ${c.event}`
  if ("is" in c)
    return typeof c.is === "boolean" ? (c.is ? by(c.path) : `not ${by(c.path)}`) : `${by(c.path)} = ${scalar(c.is)}`
  if ("band" in c) return by(c.path) + " ∈ " + [c.band].flat().join(" / ")
  return `${by(c.path)} ${OP[c.op]} ${c.value}`
}

export const patchOp = (op: JsonPatch.JsonPatchOperation, by: Label): string =>
  op.op === "remove" ? `remove ${by(op.path)}` : `${by(op.path)} = ${scalar(op.value)}`
