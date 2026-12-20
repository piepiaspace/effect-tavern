// The world's operations as the catalog lists them (capabilities/world.ts is what they run): each over the world its
// call names, or a shelved or drafted card's (catalog/shelved-world.ts), the state it is given checked against the shape first.
import { Effect, Schema } from "effect"
import { CapabilityError, type OpPath } from "./env.ts"
import { defineOp, type OpContext } from "../catalog/op.ts"
import { fromShelf, onShelf, type WorldCall } from "../catalog/shelved-world.ts"
import { StorybookSpec } from "../storybook.ts"
import {
  actIn,
  compileWorld,
  holdsIn,
  patchIn,
  storyIn,
  WorldActInput,
  WorldActOutput,
  WorldHoldsInput,
  WorldHoldsOutput,
  WorldPatchInput,
  WorldStateOutput,
  WorldStoryInput,
  WorldStoryOutput,
  type CompiledWorld,
  type Over,
} from "./world.ts"

/** An operation over the world its request names, or a shelved card's. */
const named =
  <I extends WorldCall & { readonly state?: Schema.Json }, A>(
    op: OpPath,
    run: (world: CompiledWorld, input: Over<I>) => Effect.Effect<A, CapabilityError>,
  ) =>
  (call: I, ctx: OpContext): Effect.Effect<A, CapabilityError> =>
    Effect.gen(function* () {
      const input = yield* fromShelf(op, call, ctx)
      const world = yield* compileWorld(input)
      if (input.stateSpec && input.state !== undefined)
        yield* world.compiled.validateEffect(input.state).pipe(
          Effect.mapError(
            (e) =>
              new CapabilityError({
                capability: "world",
                code: "rejected",
                message: e.path ? `state ${e.message}` : `state: ${e.message}`,
              }),
          ),
        )
      return yield* run(world, input)
    })

const WorldStoryOpInput = onShelf(WorldStoryInput).mapFields((f) => ({
  ...f,
  storybook: Schema.optionalKey(StorybookSpec),
}))
/** Where a storybook stands, the storybook the call names or its card's. */
const storyNamed = (world: CompiledWorld, input: Over<typeof WorldStoryOpInput.Type>) =>
  input.storybook
    ? storyIn(world, { ...input, storybook: input.storybook })
    : Effect.fail(
        new CapabilityError({
          capability: "world",
          code: "rejected",
          message: "world.story: no storybook: give storybook, or the id of a card that has one",
        }),
      )

export const worldActOp = /* @__PURE__ */ defineOp({
  name: "world.act",
  title: "Act in a world",
  description:
    "a player's action through the card's code: the patch, the events, the state after, and with a storybook the knots active after it. To play on, pass back the state, actCount and activeKnots it returns; leave activeKnots out on the first act to start from the start knots. Name a card on the shelf, or a draft, by its id, or give its stateSpec and logic",
  input: onShelf(WorldActInput),
  output: WorldActOutput,
  effects: {},
  tier: "direct",
  run: named("world.act", actIn),
})

export const worldPatchOp = /* @__PURE__ */ defineOp({
  name: "world.patch",
  title: "Edit a world's state",
  description:
    "a player's own edit, checked against the state's shape as given: card.logic's normalize does not run on it, so a value outside the shape is refused, not clamped. Name a card on the shelf, or a draft, by its id, or give its stateSpec and logic",
  input: onShelf(WorldPatchInput),
  output: WorldStateOutput,
  effects: {},
  tier: "direct",
  run: named("world.patch", patchIn),
})

export const worldHoldsOp = /* @__PURE__ */ defineOp({
  name: "world.holds",
  title: "Test a condition",
  description:
    "whether a condition holds at a state. Name a card on the shelf, or a draft, by its id, or give its stateSpec and logic",
  input: onShelf(WorldHoldsInput),
  output: WorldHoldsOutput,
  effects: {},
  tier: "direct",
  run: named("world.holds", holdsIn),
})

export const worldStoryOp = /* @__PURE__ */ defineOp({
  name: "world.story",
  title: "Where a storybook stands",
  description:
    "where a storybook stands at a state, and why: every knot with how it stands, its own when and each divert's when as they read here, the active knots' stage switches, the cues ahead. A knot stays active until one of its diverts fires, and an event holds only in the call that gives it, so pass the last call's activeKnots to go on, or leave activeKnots out to start from the start knots. A knot's standing: start (a start knot, no activeKnots given), kept (active, none of its diverts fired), entered (a divert brought it here), left (one of its own diverts fired), unreached (not active in this call, so its diverts were not read). A knot's own when only decides whether the narrator reads it. Name a card on the shelf, or a draft, by its id, or give its storybook, stateSpec and logic",
  input: WorldStoryOpInput,
  output: WorldStoryOutput,
  effects: {},
  tier: "direct",
  run: named("world.story", storyNamed),
})
