// Declared rules as phrases: a condition or patch op in the words a player reads on the card page.
import type { JsonPatch } from "effect"
import { holds, lookup, type Cond, type State as Paths } from "./cond.ts"
import { conditionChildren } from "./paths.ts"
import { fieldLabel, parseScopePath, type CompiledState } from "./state.ts"
import type { ConditionDetail } from "./trace.ts"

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

/** A condition read at a state: in words, whether it holds, and each part with the value it read (a part an `all` or an
 *  `any` never reached is `skipped`). What a left-out fragment and a storybook knot explain themselves with. */
export const evaluateCondition = (
  c: Cond,
  state: Paths,
  by: (path: string) => string,
  events: readonly string[] = [],
): { expr: string; passed: boolean; details: ConditionDetail[] } => {
  const details: ConditionDetail[] = []
  const markSkipped = (path: string, node: Cond) => {
    const expr = cond(node, by)
    if ("path" in node) {
      details.push({ path: node.path, label: by(node.path), expr, passed: false, actual: undefined, skipped: true })
      return
    }
    if ("event" in node) {
      details.push({ path, label: node.event, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    const children = conditionChildren(path, node)
    if (!children.length) {
      details.push({ path, label: expr, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    for (const [childPath, child] of children) markSkipped(childPath, child)
  }
  const evalNode = (path: string, node: Cond): boolean => {
    const expr = cond(node, by)
    if ("path" in node) {
      const passed = holds(node, state, events)
      details.push({
        path: node.path,
        label: by(node.path),
        expr,
        passed,
        actual: lookup(state, node.path),
      })
      return passed
    }
    if ("event" in node) {
      const passed = events.includes(node.event)
      details.push({
        path,
        label: node.event,
        expr,
        passed,
        actual: passed,
      })
      return passed
    }
    if ("not" in node) {
      return !evalNode(`${path}.not`, node.not)
    }
    const isAll = "all" in node
    const items = isAll ? node.all : node.any
    const key = isAll ? "all" : "any"
    if (!items.length) {
      details.push({ path, label: expr, expr, passed: isAll, actual: isAll })
      return isAll
    }
    let ok = isAll
    for (let i = 0; i < items.length; i++) {
      const childPath = `${path}.${key}[${i}]`
      if (ok !== isAll) {
        markSkipped(childPath, items[i])
        continue
      }
      if (evalNode(childPath, items[i]) !== isAll) ok = !isAll
    }
    return ok
  }
  const passed = evalNode("when", c)
  return { expr: cond(c, by), passed, details }
}

export const patchOp = (op: JsonPatch.JsonPatchOperation, by: Label): string =>
  op.op === "remove" ? `remove ${by(op.path)}` : `${by(op.path)} = ${scalar(op.value)}`
