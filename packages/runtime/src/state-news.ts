// News-Only state projection (#332 Stage C): collapses dormant subtrees that still equal `initial` zero/empty defaults,
// while preserving non-zero initial state (e.g. hp: 100, act: 1) and explicit transitions to zero (e.g. hp: 100 -> 0).
import type { Schema } from "effect"
import { sameValue } from "./same.ts"

const OMIT_NEWS = Symbol("omit-news")

const isPlainJsonObject = (v: Schema.Json): v is { readonly [key: string]: Schema.Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const isDormant = (v: Schema.Json): boolean => {
  if (v === null || v === false || v === 0 || v === "") return true
  if (Array.isArray(v)) return v.length === 0
  if (isPlainJsonObject(v)) return Object.values(v).every(isDormant)
  return false
}

/** Returns state with untouched dormant (zero/empty/false/null) initial subtrees collapsed. */
export const newsState = (initial: Schema.Json, current: Schema.Json): Schema.Json => {
  const prune = (init: Schema.Json | undefined, cur: Schema.Json): Schema.Json | typeof OMIT_NEWS => {
    if (init !== undefined && sameValue(init, cur) && isDormant(cur)) return OMIT_NEWS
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

/** Formats `newsState(initial, current)` as JSON, or `undefined` when it collapses to an empty `{}`. */
export const newsStateText = (initial: Schema.Json, current: Schema.Json): string | undefined => {
  const news = newsState(initial, current)
  return isPlainJsonObject(news) && Object.keys(news).length === 0 ? undefined : JSON.stringify(news)
}
