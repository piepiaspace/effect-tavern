// News-Only state projection (#332 Stage C): collapses unchanged initial defaults/zero/empty subtrees.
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

/** Returns only state paths that differ from `initial`, collapsing untouched default/empty subtrees. */
export const newsState = (initial: Schema.Json, current: Schema.Json): Schema.Json => {
  const prune = (init: Schema.Json | undefined, cur: Schema.Json): Schema.Json | typeof OMIT_NEWS => {
    if (init !== undefined && jsonEqual(init, cur)) return OMIT_NEWS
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
