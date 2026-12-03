import { textOf, type Turn } from "../journal.ts"
import type { RecordResult } from "../world.ts"
import { setStage } from "../stage-state.ts"
// What a stage's outcome does to its node, as pure functions of the node as it stands at the commit (session.ts
// `patch`): record and theater run at once and both write `products`, so each reduces the current node and never
// writes back a copy it read before the other committed.

/** The prose of `reply` replaced: it is the text parts joined, so it goes back as the first and the others drop; the
 *  other parts (reasoning) stand. */
export const withProse = <B>(reply: Turn<B>["reply"], text: string): Turn<B>["reply"] => {
  let first = true
  return reply.flatMap((p): Turn<B>["reply"][number][] =>
    p.type !== "text" ? [p] : first ? ((first = false), [{ ...p, text }]) : [],
  )
}

/** The node with its prose polished to `text`: the narrator's prose kept as `rawProse` when the polish changed it, and
 *  gone (the reply back to it) when the polish leaves it as written. */
export const polishedTo = <B>(t: Turn<B>, text: string): Turn<B> => {
  const raw = t.rawProse ?? textOf(t.reply)
  const { rawProse: _, ...rest } = t
  if (text !== raw) return { ...rest, reply: withProse(t.reply, text), rawProse: raw }
  return t.rawProse === undefined ? rest : { ...rest, reply: withProse(t.reply, raw) }
}

/** The node with a record's answer in: its products over the node's (a theater's that landed first stays), its changes
 *  after the node's, its readout answers, the record committed. */
export const recordedTo = <B>(t: Turn<B>, rec: RecordResult): Turn<B> =>
  setStage(
    {
      ...t,
      products: { ...t.products, ...rec.products },
      changes: [...t.changes, ...rec.changes],
      answers: rec.answers,
    },
    "record",
    { status: "committed" },
  )
