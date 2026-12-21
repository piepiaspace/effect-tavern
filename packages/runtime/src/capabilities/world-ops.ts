// The world's operations as the catalog lists them (capabilities/world.ts is what they run): each over the world its
// call names, or a shelved or drafted card's (catalog/shelved-world.ts), the state it is given checked against the shape first.
import { Effect, Schema } from "effect"
import { CapabilityError, type OpPath } from "./env.ts"
import { defineOp, type OpContext } from "../catalog/op.ts"
import { fromShelf, onShelf, type WorldCall } from "../catalog/shelved-world.ts"
import { StorybookSpec } from "../storybook.ts"
import { ACT_CONTRACT } from "../state-check.ts"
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
  description: `Run a player action through card.logic.act (${ACT_CONTRACT}). Carry state, actCount and activeKnots into the next call.`,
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
    "Apply state edits against the declared schema. Invalid values fail validation without running card.logic.normalize.",
  input: onShelf(WorldPatchInput),
  output: WorldStateOutput,
  effects: {},
  tier: "direct",
  run: named("world.patch", patchIn),
})

export const worldHoldsOp = /* @__PURE__ */ defineOp({
  name: "world.holds",
  title: "Test a condition",
  description: "Evaluate a condition against world state and this call’s events.",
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
    "Explain active knots, diverts, stage switches and pending cues. A knot stays active until a divert fires, even when its narration condition fails.",
  input: WorldStoryOpInput,
  output: WorldStoryOutput,
  effects: {},
  tier: "direct",
  run: named("world.story", storyNamed),
})
