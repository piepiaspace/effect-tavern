import { textOf, type RecordFact, type Turn } from "../journal.ts"
import { setStage } from "../stage-state.ts"

/** The node with polish's answer beside the narrator's prose, and shown. An answer that changed nothing shows the
 *  narrator's again; an earlier take stays to go back to. */
export const polishedTo = (t: Turn, text: string): Turn => {
  if (text !== textOf(t.reply)) return { ...t, polished: { text, shown: true } }
  return t.polished ? { ...t, polished: { ...t.polished, shown: false } } : t
}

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
