// Polish, the Effect face: prose revised where it trips a lexicon (the pack's, the card's), echoes the last scenes, or
// (with a decision model) breaks a judge's or a guard's line; no hit asks nothing.
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as Polish from "@effect-tavern/runtime/src/capabilities/polish.ts"
import type { Effect } from "effect"
import { asking, type ModelCall } from "../run.ts"

/** The prose, and what it is read against: a writing pack (its lexicon and polish), or a lexicon and polish of the
 *  caller's own; the scenes before it, for echoes. */
export type PolishInput = typeof Polish.PolishInput.Encoded
export type PolishOutput = Polish.PolishOutput

export const polish = (input: PolishInput & ModelCall): Effect.Effect<PolishOutput, CapabilityError> =>
  asking("polish", Polish.PolishInput, input, Polish.PolishCapability.live.execute)
