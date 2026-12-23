// History as every reader past the narrator reads it, through the model transcript's units (projection.ts
// `turnTranscript`): Code Mode's `host.history`, the evidence port's search and window reads, and the reading copy.
import { prose, type Turn } from "./journal.ts"
import { turnTranscript } from "./projection.ts"

/** A node as history reads it: a turn narrated is its line (and its note), what it told beside its prose, and the prose;
 *  a step with no prose only what it told. The line of a turn that failed or was never narrated, an intent that never
 *  came to pass, reads nowhere. */
export const historyOf = (t: Turn): { input: string; note?: string; told: string[]; prose: string } => {
  const units = turnTranscript(t)
  const told = units.flatMap((u) => u.lines)
  return units.some((u) => u.kind === "exchange")
    ? { input: t.input.text, ...(t.input.note?.trim() && { note: t.input.note }), told, prose: prose(t) }
    : { input: "", told, prose: "" }
}
