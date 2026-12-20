// The world, the Effect face: a card's state, its code and its storybook with no model and no story. Each operation
// over JSON names its world (`act`, `patch`, `holds`, `story`); `createWorld` compiles one once and runs them over it,
// its compiled state and code handed out for the calls that take them (record).
import { CapabilityError, CodeSandbox } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CatalogOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import * as World from "@effect-tavern/runtime/src/capabilities/world.ts"
import * as WorldOps from "@effect-tavern/runtime/src/capabilities/world-ops.ts"
import type { CompiledState } from "@effect-tavern/runtime/src/state.ts"
import { cardLogicSource, type CardLogic } from "@effect-tavern/runtime/src/state.ts"
import type { CompiledLogic } from "@effect-tavern/runtime/src/state-check.ts"
import { StorybookSpec } from "@effect-tavern/runtime/src/storybook.ts"
import { Effect, Schema } from "effect"
import { decoded, pure, type Sandbox } from "../run.ts"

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

export const act = pure(WorldOps.worldActOp)
export const patch = pure(WorldOps.worldPatchOp)
export const holds = pure(WorldOps.worldHoldsOp)
export const story = pure(WorldOps.worldStoryOp)

/** A world as a card declares it: its state's shape, its code, its storybook. */
export interface WorldSource {
  readonly state?: WorldActInput["stateSpec"]
  readonly logic?: CardLogic
  readonly storybook?: WorldActInput["storybook"]
  /** Runs the card's code: a world with code needs one (`@effect-tavern/sdk/sandbox`). */
  readonly sandbox?: Sandbox
}

/** An operation's input over a world already compiled. */
export type Over<I> = World.Over<I>
/** Where a storybook stands: the world's own unless one is given. */
export type StoryOver = Omit<Over<WorldStoryInput>, "storybook"> & { readonly storybook?: WorldStoryInput["storybook"] }

/** A world compiled once, its operations as Effects. `act` settles the world's storybook unless the input names one. */
export interface CompiledWorld {
  /** The state a story of this world starts from. */
  readonly initial: Schema.Json
  /** The compiled state and code, as record takes them in place of their source (`stateSpec`, `logic`). */
  readonly stateSpec: CompiledState
  readonly logic: CompiledLogic | undefined
  /** What the card's code derives at a state. */
  readonly derive: (state: Schema.Json) => WorldStateOutput["derived"]
  readonly act: (input: Over<WorldActInput>) => Effect.Effect<WorldActOutput, CapabilityError>
  readonly patch: (input: Over<WorldPatchInput>) => Effect.Effect<WorldStateOutput, CapabilityError>
  readonly holds: (input: Over<WorldHoldsInput>) => Effect.Effect<WorldHoldsOutput, CapabilityError>
  readonly story: (input: StoryOver) => Effect.Effect<WorldStoryOutput, CapabilityError>
}

/** An operation over the world: its input read as its catalog operation reads it. */
const over =
  <S extends CatalogOp["input"], A>(
    name: string,
    schema: S,
    op: (input: S["Type"]) => Effect.Effect<A, CapabilityError>,
  ) =>
  (input: object) =>
    Effect.flatMap(decoded(name, schema, input), op)
/** A storybook's place, the world's own storybook standing in when the input names none. */
const StoryOverInput = Schema.Struct({ ...World.WorldStoryInput.fields, storybook: Schema.optionalKey(StorybookSpec) })

export const createWorld = (source: WorldSource): Effect.Effect<CompiledWorld, CapabilityError> =>
  Effect.gen(function* () {
    const { state, logic, storybook, sandbox } = source
    const compiling = Effect.flatMap(
      decoded("world", World.WorldSourceInput, {
        ...(state && { stateSpec: state }),
        ...(logic !== undefined && { logic: cardLogicSource(logic) }),
      }),
      World.compileWorld,
    )
    const w = yield* sandbox ? Effect.provideService(compiling, CodeSandbox, sandbox) : compiling
    const book = storybook && (yield* decoded("world", StorybookSpec, storybook))
    const noBook = new CapabilityError({ capability: "world", code: "rejected", message: "the world has no storybook" })
    return {
      initial: w.compiled.initial,
      stateSpec: w.compiled,
      logic: w.logic,
      derive: (at) => World.settledIn(w, at).derived,
      act: over("world/act", World.WorldActInput, (i) =>
        World.actIn(w, i.storybook || !book ? i : { ...i, storybook: book }),
      ),
      patch: over("world/patch", World.WorldPatchInput, (i) => World.patchIn(w, i)),
      holds: over("world/holds", World.WorldHoldsInput, (i) => World.holdsIn(w, i)),
      story: over("world/story", StoryOverInput, (i) => {
        const at = i.storybook ?? book
        return at ? World.storyIn(w, { ...i, storybook: at }) : Effect.fail(noBook)
      }),
    }
  })
