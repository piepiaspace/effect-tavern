// What a theater may look up as it is written: what the turn has already made public. Its answer goes to the reader as it
// is, and its words are the card's, a stranger's: neither may draw out what the story still hides.
import { contextLookup, type DeliverySnapshot, type Resource } from "../context.ts"
import type { Boundary } from "../card.ts"
import { transcriptEpoch } from "../epoch.ts"
import type { NoteRecallSnapshot } from "./notes.ts"
import type { StageViewOptions } from "./stage-view.ts"

/** What the turn itself gave its narrator, as far as a theater may look it up. The earlier turns lookup handed over word
 *  for word (`Turn.recalledHistory`) are not in it: a theater reads its own chapter, and past that what the prose told. */
export interface TurnMaterial {
  /** The turn opens a chapter or a new life: nothing before it is read. */
  readonly boundary?: Boundary | undefined
  /** The lore in its request, as delivered. */
  readonly told?: readonly DeliverySnapshot[]
  readonly recalledNotes?: readonly NoteRecallSnapshot[] | undefined
}

/** The delivered text itself, not the entry it came from: a layer or section unlocked since stays closed. */
const asDelivered = (s: DeliverySnapshot): Resource => ({
  ...s,
  access: { model: true, player: false },
  activation: "on_demand",
  disclosures: [],
})

/** A stage's materials cut to the public ones. A kind with nothing public in it is absent, so it offers no probe.
 *  `derived` is card code over the whole state, `x-hidden` fields included, and goes with them. */
export const publicMaterial = (
  { lookup: _lore, notes: _notes, derived: _derived, anchorPath = [], ...rest }: StageViewOptions,
  { boundary, told = [], recalledNotes = [] }: TurnMaterial,
): StageViewOptions => {
  const transcript = transcriptEpoch(anchorPath, boundary)
  return {
    ...rest,
    ...(transcript.length && { anchorPath, transcript }),
    ...(told.length && { lookup: contextLookup(told.map(asDelivered), []) }),
    ...(recalledNotes.length && {
      notes: new Map(recalledNotes.map((n) => [n.key, { ...n, updatedAtTurn: n.turnRefs.at(-1)! }])),
    }),
  }
}
