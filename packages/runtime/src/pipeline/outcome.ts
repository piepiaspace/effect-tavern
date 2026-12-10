import { textOf, type Turn } from "../journal.ts"
import type { RecordResult } from "../world.ts"
import { setStage } from "../stage-state.ts"
// What a stage's outcome does to its node, as pure functions of the node as it stands at the commit (session.ts
// `patch`): record and theater run at once and both write `products`, so each reduces the current node and never
// writes back a copy it read before the other committed. A stage run again on a node (`runStage`) replaces what the
// stage put there before; a stage declined after it committed (`skipStage`) takes it back.

/** The prose of `reply` replaced: it is the text parts joined, so it goes back as the first and the others drop; the
 *  other parts (reasoning) stand. */
const withProse = (reply: Turn["reply"], text: string): Turn["reply"] => {
  let first = true
  return reply.flatMap((p): Turn["reply"][number][] =>
    p.type !== "text" ? [p] : first ? ((first = false), [{ ...p, text }]) : [],
  )
}

/** The node with its prose polished to `text`: the narrator's prose kept as `rawProse` when the polish changed it, and
 *  gone (the reply back to it) when the polish leaves it as written. */
export const polishedTo = (t: Turn, text: string): Turn => {
  const raw = t.rawProse ?? textOf(t.reply)
  const { rawProse: _, ...rest } = t
  if (text !== raw) return { ...rest, reply: withProse(t.reply, text), rawProse: raw }
  return t.rawProse === undefined ? rest : { ...rest, reply: withProse(t.reply, raw) }
}

/** The node's polish taken back: the reply is the narrator's prose again, no `rawProse`, the polish declined. */
export const unpolished = (t: Turn): Turn =>
  setStage(polishedTo(t, t.rawProse ?? textOf(t.reply)), "polish", { status: "skipped" })

/** The node's products with nothing a record wrote: what is not a record's (`recorded` false: a theater's, one the card
 *  no longer declares) stays, and a passage node's digest (its seed) is back where the record may have written over it. */
const unrecorded = (t: Turn, recorded: (id: string) => boolean): Turn["products"] => ({
  ...Object.fromEntries(Object.entries(t.products).filter(([id]) => !recorded(id))),
  ...Object.fromEntries(Object.entries(t.passageSeed?.products ?? {}).filter(([id]) => recorded(id))),
})

/** Machine notes depend on this record. Invalidate them in the same commit, even if the next input
 *  preempts the new background pass. The player's own replacement still belongs to this node. */
const withoutPreparation = (turn: Turn): Turn => {
  const { notebook, motifs: _, ...node } = turn
  return node.notebookEdited ? { ...node, notebook } : node
}

/** The node with a record's answer in, in place of any record before it: its products over the node's without the last
 *  record's (a theater's stays), its changes and readout answers whole, the record committed. */
export const recordedTo = (t: Turn, rec: RecordResult, recorded: (id: string) => boolean): Turn =>
  setStage(
    {
      ...withoutPreparation(t),
      products: { ...unrecorded(t, recorded), ...rec.products },
      changes: rec.changes,
      answers: rec.answers,
    },
    "record",
    { status: "committed" },
  )

/** The node's record taken back: no changes, no answers, none of its products, the record declined. */
export const unrecordedTo = (t: Turn, recorded: (id: string) => boolean): Turn =>
  setStage({ ...withoutPreparation(t), products: unrecorded(t, recorded), changes: [], answers: {} }, "record", {
    status: "skipped",
  })
