// The world, the Effect face: a card's state, its code and its storybook with no model and no story. Each operation
// over JSON names its world (`act`, `patch`, `holds`, `story`); `createWorld` compiles one once and runs them over it.
// `divert` is the storybook's step that reads a scene, on a decision model.
import * as Divert from "@effect-tavern/runtime/src/capabilities/divert.ts"
import { CapabilityError, CodeSandbox } from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as World from "@effect-tavern/runtime/src/capabilities/world.ts"
import { cardLogicSource, type CardLogic } from "@effect-tavern/runtime/src/state.ts"
import { Effect, type Schema } from "effect"
import { asking, decoded, pure, type ModelCall, type PureCall, type Sandbox } from "../run.ts"

/** A player's action through the card's code (`act`), and the storybook it settles. */
export type WorldActInput = typeof World.WorldActInput.Encoded
export type WorldActOutput = World.WorldActOutput
/** A player's own edit of the state, checked against its shape. */
export type WorldPatchInput = typeof World.WorldPatchInput.Encoded
export type WorldStateOutput = World.WorldStateOutput
/** A condition at a state. */
export type WorldHoldsInput = typeof World.WorldHoldsInput.Encoded
export type WorldHoldsOutput = World.WorldHoldsOutput
/** A storybook at a state: its active knots, their stage switches, the cues ahead. */
export type WorldStoryInput = typeof World.WorldStoryInput.Encoded
export type WorldStoryOutput = World.WorldStoryOutput
/** The storybook, its knots active before a scene, the scene, and the condition scope after it. */
export type DivertInput = typeof Divert.DivertInput.Encoded
export type DivertOutput = Divert.DivertOutput

export const act = (input: WorldActInput & PureCall): Effect.Effect<WorldActOutput, CapabilityError> =>
  pure("world/act", World.WorldActInput, input, World.WorldEngine.live.act)
export const patch = (input: WorldPatchInput & PureCall): Effect.Effect<WorldStateOutput, CapabilityError> =>
  pure("world/patch", World.WorldPatchInput, input, World.WorldEngine.live.patch)
export const holds = (input: WorldHoldsInput & PureCall): Effect.Effect<WorldHoldsOutput, CapabilityError> =>
  pure("world/holds", World.WorldHoldsInput, input, World.WorldEngine.live.holds)
export const story = (input: WorldStoryInput & PureCall): Effect.Effect<WorldStoryOutput, CapabilityError> =>
  pure("world/story", World.WorldStoryInput, input, World.WorldEngine.live.story)
export const divert = (input: DivertInput & ModelCall): Effect.Effect<DivertOutput, CapabilityError> =>
  asking("divert", Divert.DivertInput, input, Divert.DivertCapability.live.execute)

/** A world as a card declares it: its state's shape, its code, its storybook. */
export interface WorldSource {
  readonly state?: WorldActInput["stateSpec"]
  readonly logic?: CardLogic
  readonly storybook?: WorldActInput["storybook"]
  /** Runs the card's code: a world with code needs one (`@effect-tavern/sdk/sandbox`). */
  readonly sandbox?: Sandbox
}

/** An operation's input over a world already compiled. */
export type Over<I> = Omit<I, "stateSpec" | "logic">
/** Where a storybook stands: the world's own unless one is given. */
export type StoryOver = Omit<Over<WorldStoryInput>, "storybook"> & { readonly storybook?: WorldStoryInput["storybook"] }

/** A world compiled once, its operations as Effects. `act` settles the world's storybook unless the input names one. */
export interface CompiledWorld {
  /** The state a story of this world starts from. */
  readonly initial: Schema.Json
  /** What the card's code derives at a state. */
  readonly derive: (state: Schema.Json) => WorldStateOutput["derived"]
  readonly act: (input: Over<WorldActInput>) => Effect.Effect<WorldActOutput, CapabilityError>
  readonly patch: (input: Over<WorldPatchInput>) => Effect.Effect<WorldStateOutput, CapabilityError>
  readonly holds: (input: Over<WorldHoldsInput>) => Effect.Effect<WorldHoldsOutput, CapabilityError>
  readonly story: (input: StoryOver) => Effect.Effect<WorldStoryOutput, CapabilityError>
}

export const createWorld = (source: WorldSource): Effect.Effect<CompiledWorld, CapabilityError> => {
  const { state, logic, storybook: book, sandbox } = source
  const compiling = Effect.flatMap(
    decoded("world", World.WorldSourceInput, {
      ...(state && { stateSpec: state }),
      ...(logic !== undefined && { logic: cardLogicSource(logic) }),
    }),
    World.compileWorld,
  )
  return Effect.map(
    sandbox ? Effect.provideService(compiling, CodeSandbox, sandbox) : compiling,
    (w): CompiledWorld => ({
      initial: w.compiled.initial,
      derive: (at) => World.settledIn(w, at).derived,
      act: (input) =>
        Effect.flatMap(decoded("world/act", World.WorldActInput, { ...(book && { storybook: book }), ...input }), (i) =>
          World.actIn(w, i),
        ),
      patch: (input) =>
        Effect.flatMap(decoded("world/patch", World.WorldPatchInput, input), (i) => World.patchIn(w, i)),
      holds: (input) =>
        Effect.flatMap(decoded("world/holds", World.WorldHoldsInput, input), (i) => World.holdsIn(w, i)),
      story: ({ storybook = book, ...input }) =>
        storybook
          ? Effect.flatMap(decoded("world/story", World.WorldStoryInput, { ...input, storybook }), (i) =>
              World.storyIn(w, i),
            )
          : Effect.fail(
              new CapabilityError({ capability: "world", code: "rejected", message: "the world has no storybook" }),
            ),
    }),
  )
}
