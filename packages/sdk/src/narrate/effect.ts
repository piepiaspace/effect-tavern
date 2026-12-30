// Narrate, the Effect face: the scene's prose from a card and a history, as one output or as a stream of its deltas
// and then its output (streaming.ts).
import * as Narrate from "@effect-tavern/runtime/src/capabilities/narrate.ts"
import { following, whole, type Frame } from "../streaming.ts"

/** What narrate writes from: a card under the player's rows, the scene's state, the history, what the turn reads. */
export type NarrateInput = typeof Narrate.NarrateInput.Encoded
export type NarrateOutput = Narrate.NarrateOutput

/** A narration as it goes: each piece of prose (or reasoning) as it is written, then what it gave. */
export type NarrateFrame = Frame<NarrateOutput>

export const narrate = whole(Narrate.narrateOp)
export const narrateStream = following(Narrate.narrateOp)
