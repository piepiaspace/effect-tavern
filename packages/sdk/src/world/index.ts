// The world as plain calls: every operation answers at once in process (and throws a `CapabilityError`), or as a
// promise from a tavern; `createWorld` compiles a card's world once, its operations then plain values.
import type { Schema } from "effect"
import { plainPure, promised, settled } from "../run.ts"
import * as E from "./effect.ts"
import type {
  Over,
  StoryOver,
  WorldActInput,
  WorldActOutput,
  WorldHoldsInput,
  WorldHoldsOutput,
  WorldPatchInput,
  WorldSource,
  WorldStateOutput,
  WorldStoryInput,
  WorldStoryOutput,
} from "./effect.ts"

export type {
  WorldActInput,
  WorldActOutput,
  WorldHoldsInput,
  WorldHoldsOutput,
  WorldPatchInput,
  WorldSource,
  WorldStateOutput,
  WorldStoryInput,
  WorldStoryOutput,
} from "./effect.ts"

export const act = plainPure<WorldActInput, WorldActOutput>(E.act)
export const patch = plainPure<WorldPatchInput, WorldStateOutput>(E.patch)
export const holds = plainPure<WorldHoldsInput, WorldHoldsOutput>(E.holds)
export const story = plainPure<WorldStoryInput, WorldStoryOutput>(E.story)

/** A world compiled once; each operation answers at once and throws a `CapabilityError`. */
export interface CompiledWorld extends Pick<E.CompiledWorld, "stateSpec" | "logic"> {
  readonly initial: Schema.Json
  readonly derive: (state: Schema.Json) => WorldStateOutput["derived"]
  readonly act: (input: Over<WorldActInput>) => WorldActOutput
  readonly patch: (input: Over<WorldPatchInput>) => WorldStateOutput
  readonly holds: (input: Over<WorldHoldsInput>) => WorldHoldsOutput
  readonly story: (input: StoryOver) => WorldStoryOutput
}

export const createWorld = async (source: WorldSource): Promise<CompiledWorld> => {
  const w = await promised(E.createWorld(source))
  return {
    initial: w.initial,
    stateSpec: w.stateSpec,
    logic: w.logic,
    derive: w.derive,
    act: (input) => settled(w.act(input)),
    patch: (input) => settled(w.patch(input)),
    holds: (input) => settled(w.holds(input)),
    story: (input) => settled(w.story(input)),
  }
}
