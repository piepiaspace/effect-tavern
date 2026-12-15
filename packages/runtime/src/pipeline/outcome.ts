import type { JsonPatch } from "effect"
import { textOf, type Turn } from "../journal.ts"
import { setStage } from "../stage-state.ts"

export interface RecordResult {
  readonly patches: readonly JsonPatch.JsonPatchOperation[]
  readonly events: readonly string[]
}

const withProse = (reply: Turn["reply"], text: string): Turn["reply"] => {
  let first = true
  return reply.flatMap((p): Turn["reply"][number][] =>
    p.type !== "text" ? [p] : first ? ((first = false), [{ ...p, text }]) : [],
  )
}

export const polishedTo = (t: Turn, text: string): Turn => {
  const raw = t.rawProse ?? textOf(t.reply)
  const { rawProse: _, ...rest } = t
  if (text !== raw) return { ...rest, reply: withProse(t.reply, text), rawProse: raw }
  return t.rawProse === undefined ? rest : { ...rest, reply: withProse(t.reply, raw) }
}

export const unpolished = (t: Turn): Turn =>
  setStage(polishedTo(t, t.rawProse ?? textOf(t.reply)), "polish", { status: "skipped" })

export const recordedTo = (t: Turn, rec: RecordResult): Turn =>
  setStage({ ...t, patches: rec.patches, events: rec.events }, "record", { status: "committed" })

export const unrecordedTo = (t: Turn): Turn => {
  const { activeKnots: _drop, ...rest } = t
  return setStage({ ...rest, patches: [], events: [] }, "record", { status: "skipped" })
}
