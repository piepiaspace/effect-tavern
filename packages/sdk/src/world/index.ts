// The world as plain calls: every operation answers at once in process (and throws a `CapabilityError`), or as a
// promise from a tavern; `createWorld` compiles a card's world once, its operations then plain values. `divert` asks a
// decision model, so it is a promise.
import type { Schema } from "effect"
import type { Tavern } from "../remote.ts"
import { promised, settled, type Cancel, type ModelCall, type PureCall } from "../run.ts"
import * as E from "./effect.ts"
import type {
  DivertInput,
  DivertOutput,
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
  DivertInput,
  DivertOutput,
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

type Local = Omit<PureCall, "tavern">
type OnTavern = { readonly tavern: Tavern } & Cancel

export function act(input: WorldActInput & Local): WorldActOutput
export function act(input: WorldActInput & OnTavern): Promise<WorldActOutput>
export function act(input: WorldActInput & PureCall & Cancel) {
  return input.tavern ? promised(E.act(input), input) : settled(E.act(input))
}
export function patch(input: WorldPatchInput & Local): WorldStateOutput
export function patch(input: WorldPatchInput & OnTavern): Promise<WorldStateOutput>
export function patch(input: WorldPatchInput & PureCall & Cancel) {
  return input.tavern ? promised(E.patch(input), input) : settled(E.patch(input))
}
export function holds(input: WorldHoldsInput & Local): WorldHoldsOutput
export function holds(input: WorldHoldsInput & OnTavern): Promise<WorldHoldsOutput>
export function holds(input: WorldHoldsInput & PureCall & Cancel) {
  return input.tavern ? promised(E.holds(input), input) : settled(E.holds(input))
}
export function story(input: WorldStoryInput & Local): WorldStoryOutput
export function story(input: WorldStoryInput & OnTavern): Promise<WorldStoryOutput>
export function story(input: WorldStoryInput & PureCall & Cancel) {
  return input.tavern ? promised(E.story(input), input) : settled(E.story(input))
}

export const divert = (input: DivertInput & ModelCall & Cancel): Promise<DivertOutput> =>
  promised(E.divert(input), input)

/** A world compiled once; each operation answers at once and throws a `CapabilityError`. */
export interface CompiledWorld {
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
    derive: w.derive,
    act: (input) => settled(w.act(input)),
    patch: (input) => settled(w.patch(input)),
    holds: (input) => settled(w.holds(input)),
    story: (input) => settled(w.story(input)),
  }
}
