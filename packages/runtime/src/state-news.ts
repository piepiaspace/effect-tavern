// News-Only state projection (#332 Stage C): collapses dormant subtrees that still equal `initial` zero/empty defaults,
// while preserving non-zero initial state (e.g. hp: 100, act: 1) and explicit transitions to zero (e.g. hp: 100 -> 0).
import type { Schema } from "effect"

const OMIT_NEWS = Symbol("omit-news")

const isPlainJsonObject = (v: Schema.Json): v is { readonly [key: string]: Schema.Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const jsonEqual = (a: Schema.Json, b: Schema.Json): boolean => {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, idx) => jsonEqual(item, b[idx]))
  if (isPlainJsonObject(a) && isPlainJsonObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
  }
  return false
}

const isDormant = (v: Schema.Json): boolean => {
  if (v === null || v === false || v === 0 || v === "") return true
  if (Array.isArray(v)) return v.length === 0
  if (isPlainJsonObject(v)) return Object.values(v).every(isDormant)
  return false
}

/** Returns state with untouched dormant (zero/empty/false/null) initial subtrees collapsed. */
export const newsState = (initial: Schema.Json, current: Schema.Json): Schema.Json => {
  const prune = (init: Schema.Json | undefined, cur: Schema.Json): Schema.Json | typeof OMIT_NEWS => {
    if (init !== undefined && jsonEqual(init, cur) && isDormant(cur)) return OMIT_NEWS
    if (isPlainJsonObject(cur)) {
      const initObj = init !== undefined && isPlainJsonObject(init) ? init : undefined
      const out: Record<string, Schema.Json> = {}
      let kept = false
      for (const [k, v] of Object.entries(cur)) {
        if (initObj && Object.hasOwn(initObj, k)) {
          const sub = prune(initObj[k], v)
          if (sub !== OMIT_NEWS) {
            out[k] = sub
            kept = true
          }
        } else {
          out[k] = v
          kept = true
        }
      }
      return kept ? out : OMIT_NEWS
    }
    return cur
  }
  const result = prune(initial, current)
  if (result === OMIT_NEWS) return isPlainJsonObject(current) ? {} : current
  return result
}
