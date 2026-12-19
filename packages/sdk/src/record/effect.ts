// What an established scene leaves, the Effect face: the state it leaves (record), its side products (theater) and the
// storybook's step it may take (divert), read from prose that stands or facts set down, never from what the player only
// meant to do.
import * as Divert from "@effect-tavern/runtime/src/capabilities/divert.ts"
import * as Record from "@effect-tavern/runtime/src/capabilities/record.ts"
import * as Theater from "@effect-tavern/runtime/src/capabilities/theater.ts"
import type { CompiledState } from "@effect-tavern/runtime/src/state.ts"
import type { CompiledLogic } from "@effect-tavern/runtime/src/state-check.ts"
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { Effect } from "effect"
import { asking, type ModelCall } from "../asking.ts"

/** The state's shape and the state before, the scene, and the card's code: as JSON and source, or as a world's compiled
 *  handles (`createWorld`'s `stateSpec` and `logic`). */
export type RecordInput = Omit<typeof Record.RecordInput.Encoded, "stateSpec" | "logic"> & {
  readonly stateSpec: typeof Record.RecordInput.Encoded.stateSpec | CompiledState
  readonly logic?: string | CompiledLogic
}
export type RecordOutput = Record.RecordOutput
/** One product of the card's (or pack's) theaters, over the scene and its condition scope. */
export type TheaterInput = typeof Theater.TheaterInput.Encoded
export type TheaterOutput = Theater.TheaterOutput
/** The products asked for, and the scene they would be read against. */
export type TheaterJudgeInput = typeof Theater.TheaterJudgeInput.Encoded
export type TheaterJudgeOutput = Theater.TheaterJudgeOutput
/** The storybook, its knots active before a scene, the scene, and the condition scope after it. */
export type DivertInput = typeof Divert.DivertInput.Encoded
export type DivertOutput = Divert.DivertOutput

/** A compiled handle is passed as it is (it stays in process). */
const handle = (key: string, value: unknown) =>
  (key === "stateSpec" && typeof value === "object" && value !== null && "bakePatch" in value) ||
  (key === "logic" && typeof value === "object" && value !== null)

export const record = asking(Record.recordDoor, handle) as (
  call: RecordInput & ModelCall,
) => Effect.Effect<RecordOutput, CapabilityError>
export const theater = asking(Theater.theaterDoor)
/** The products a decision model reads as clearly unrelated to the scene: none without a decision model. */
export const judgeTheaters = asking(Theater.theaterJudgeDoor)
/** The storybook's cue diverts a decision model reads as taken by the scene. */
export const divert = asking(Divert.divertDoor)
