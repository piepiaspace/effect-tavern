// What an established scene leaves, the Effect face: the state it leaves (record) and its side products (theater), read
// from prose that stands or facts set down, never from what the player only meant to do.
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as Record from "@effect-tavern/runtime/src/capabilities/record.ts"
import * as Theater from "@effect-tavern/runtime/src/capabilities/theater.ts"
import type { Effect } from "effect"
import { asking, type ModelCall } from "../run.ts"

/** The state's shape and the state before, the scene, and the card's code as source. */
export type RecordInput = typeof Record.RecordInput.Encoded
export type RecordOutput = Record.RecordOutput
/** One product of the card's (or pack's) theaters, over the scene and its condition scope. */
export type TheaterInput = typeof Theater.TheaterInput.Encoded
export type TheaterOutput = Theater.TheaterOutput
/** The products asked for, and the scene they would be read against. */
export type TheaterJudgeInput = typeof Theater.TheaterJudgeInput.Encoded
export type TheaterJudgeOutput = Theater.TheaterJudgeOutput

export const record = (input: RecordInput & ModelCall): Effect.Effect<RecordOutput, CapabilityError> =>
  asking("record", Record.RecordInput, input, Record.RecordCapability.live.execute)

export const theater = (input: TheaterInput & ModelCall): Effect.Effect<TheaterOutput, CapabilityError> =>
  asking("theater", Theater.TheaterInput, input, Theater.TheaterCapability.live.execute)

/** The products a decision model reads as clearly unrelated to the scene: none without a decision model. */
export const judgeTheaters = (
  input: TheaterJudgeInput & ModelCall,
): Effect.Effect<TheaterJudgeOutput, CapabilityError> =>
  asking("theater/judge", Theater.TheaterJudgeInput, input, Theater.TheaterCapability.live.judge)
