import { textOf, type RecordFact, type Turn } from "../journal.ts"
import { setStage } from "../stage-state.ts"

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

/** The node with record's answer as its record segment, and nothing else of it moved: its pre, its amendments and every
 *  node after it stand as they were. An answer that wrote nothing leaves no segment. */
export const recordedTo = (t: Turn, rec: RecordFact): Turn => {
  const { record: _, ...rest } = t
  const next = rec.patches.length || rec.events.length ? { ...rest, record: rec } : rest
  return setStage(next, "record", { status: "committed" })
}

/** The node with its record segment gone, the player having declined it; its knots are evaluated again from its
 *  parent's (run.ts `storybookWithoutRecord`). */
export const unrecordedTo = (t: Turn): Turn => {
  const { activeKnots: _drop, record: _record, ...rest } = t
  return setStage(rest, "record", { status: "skipped" })
}
