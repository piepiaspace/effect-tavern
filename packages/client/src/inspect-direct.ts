import type { Row } from "./inspect.ts"
import { committedValue } from "./inspect.ts"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const strings = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []

/** The off-stage jobs this client reads the answers of: the recent scenes' motifs, keeping the branch's notes, and a
 *  scene's media. */
const KNOWN = ["motifs", "dream", "media"] as const
export type KnownRole = (typeof KNOWN)[number]
export const knownRole = (role: string): role is KnownRole => (KNOWN as readonly string[]).includes(role)
export interface Directed {
  motifs?: readonly string[]
  notes?: readonly { readonly key: string; readonly body: string }[]
  forget?: readonly string[]
  /** What a run gave its turn, each by its label ("" for one without): both there, however few, when it made media. */
  pictures?: readonly string[]
  sounds?: readonly string[]
}
const labels = (v: unknown) =>
  Array.isArray(v) ? v.filter(isObj).map((m) => (typeof m["label"] === "string" ? m["label"].trim() : "")) : []

/** Which off-stage job a `direct` LLM call did, by the task it was filed under (none: motifs). The call log outlives
 *  its jobs: a task this client does not know (one since retired) is its stored name, its answer read as stored. */
export const directRole = (r: Row | undefined): string | undefined => {
  if (!r || r.phase !== "direct" || r.call.via === "decision") return undefined
  return r.call.task ?? "motifs"
}

/** Structured off-stage answer of a job this client knows: the motifs, the notes a dream kept and the ones it archived,
 *  or the pictures and sounds a companion made. */
export const directed = (r: Row): Directed | undefined => {
  const role = directRole(r)
  if (!role || !knownRole(role) || r.call.fault) return undefined
  const v = committedValue(r.call.out)
  if (!isObj(v)) return undefined
  if (role === "media") return { pictures: labels(v["illustrations"]), sounds: labels(v["audio"]) }
  const motifs = strings(v["motifs"])
  const notes = (Array.isArray(v["notes"]) ? v["notes"] : []).flatMap((n: unknown) =>
    isObj(n) && typeof n["key"] === "string" && typeof n["body"] === "string"
      ? [{ key: n["key"], body: n["body"] }]
      : [],
  )
  const forget = strings(v["forget"])
  return {
    ...(motifs.length && { motifs }),
    ...(notes.length && { notes }),
    ...(forget.length && { forget }),
  }
}
