import type { Row } from "./inspect.ts"
import { committedValue } from "./inspect.ts"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const strings = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []

/** Which off-stage job a `direct` LLM call did: the recent scenes' motifs, the window's handoff, or keeping the
 *  branch's notes. */
export type DirectRole = "motifs" | "handoff" | "dream"
export interface Directed {
  motifs?: readonly string[]
  notes?: readonly { readonly key: string; readonly body: string }[]
  forget?: readonly string[]
  handoff?: string
}

export const directRole = (r: Row | undefined): DirectRole | undefined => {
  if (!r || r.phase !== "direct" || r.call.via === "decision") return undefined
  return r.call.task === "dream" || r.call.task === "handoff" ? r.call.task : "motifs"
}

/** Structured off-stage answer: the motifs, the window's handoff, or the notes a dream kept. */
export const directed = (r: Row): Directed | undefined => {
  if (r.phase !== "direct" || r.call.via === "decision" || r.call.fault) return undefined
  const v = committedValue(r.call.out)
  if (!isObj(v)) return undefined
  const motifs = strings(v["motifs"])
  const notes = (Array.isArray(v["notes"]) ? v["notes"] : []).flatMap((n: unknown) =>
    isObj(n) && typeof n["key"] === "string" && typeof n["body"] === "string"
      ? [{ key: n["key"], body: n["body"] }]
      : [],
  )
  const forget = strings(v["forget"])
  const handoff = typeof v["handoff"] === "string" ? v["handoff"].trim() : ""
  return {
    ...(motifs.length && { motifs }),
    ...(notes.length && { notes }),
    ...(forget.length && { forget }),
    ...(handoff && { handoff }),
  }
}
