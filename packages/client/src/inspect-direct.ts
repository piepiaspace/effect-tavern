import type { Row } from "./inspect.ts"
import { committedValue } from "./inspect.ts"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const strings = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []

/** Which side of `narrate` a `direct` LLM call sits on, or that it kept the branch's notes. */
export type DirectRole = "pre-turn" | "post-turn" | "dream"
export interface Directed {
  nextDirection?: string
  beats?: readonly string[]
  offscreen?: readonly string[]
  motifs?: readonly string[]
  notes?: readonly { readonly key: string; readonly body: string }[]
  forget?: readonly string[]
  handoff?: string
}

export const directRole = (rs: readonly Row[], i: number): DirectRole | undefined => {
  const r = rs[i]
  if (!r || r.phase !== "direct" || r.call.via === "decision") return undefined
  if (r.call.task === "dream") return "dream"
  const narrate = rs.findIndex((x) => x.phase === "narrate")
  if (narrate >= 0) return i < narrate ? "pre-turn" : "post-turn"
  const cv = committedValue(r.call.out)
  return isObj(cv) && ("beats" in cv || "offscreen" in cv || "motifs" in cv) ? "post-turn" : "pre-turn"
}

/** Structured director answer (pre-turn `nextDirection` or post-turn `StageNotebook` + `motifs`). */
export const directed = (r: Row): Directed | undefined => {
  if (r.phase !== "direct" || r.call.via === "decision" || r.call.fault) return undefined
  const v = committedValue(r.call.out)
  if (!isObj(v)) return undefined
  const nextDirection = typeof v["nextDirection"] === "string" ? v["nextDirection"].trim() : ""
  const beats = strings(v["beats"])
  const offscreen = strings(v["offscreen"])
  const motifs = strings(v["motifs"])
  const notes = (Array.isArray(v["notes"]) ? v["notes"] : []).flatMap((n: unknown) =>
    isObj(n) && typeof n["key"] === "string" && typeof n["body"] === "string"
      ? [{ key: n["key"], body: n["body"] }]
      : [],
  )
  const forget = strings(v["forget"])
  const handoff = typeof v["handoff"] === "string" ? v["handoff"].trim() : ""
  return {
    ...(nextDirection && { nextDirection }),
    ...(beats.length && { beats }),
    ...(offscreen.length && { offscreen }),
    ...(motifs.length && { motifs }),
    ...(notes.length && { notes }),
    ...(forget.length && { forget }),
    ...(handoff && { handoff }),
  }
}
