// The world: a card's world with no model and no story. Its state shape and starting state, what its code derives
// and does on a player's action (in the code sandbox), whether a condition holds at a state, a player's own edit
// checked against the shape and against what card.logic alone writes, and where its storybook stands: the active knots
// once pure diverts settle, their stage switches and any conflict between them. Cue diverts need a model and are the
// divert capability's (divert.ts). A story settles its turns through the same parts (derived.ts, session.ts).
import { Effect, JsonPatch, Schema } from "effect"
import { Cond, holds, type State as Paths } from "../cond.ts"
import { mergeKnotPolicies, PIPELINE_STAGES, PipelinePolicy } from "../plan.ts"
import {
  applyPatch,
  compileState,
  fieldMeta,
  JsonPatchOp,
  StateError,
  StateSpec,
  type CompiledState,
} from "../state.ts"
import { landOp } from "../state-authority.ts"
import type { CompiledLogic } from "../state-check.ts"
import { actSeed } from "../turn-fold.ts"
import {
  KnotId,
  KnotKind,
  planDiverts,
  projectedKnots,
  settlePureDiverts,
  startKnots,
  StorybookSpec,
} from "../storybook.ts"
import { CapabilityError, sandboxedLogic, tryCapability } from "./env.ts"
import { defineOp } from "../catalog/op.ts"

/** A player's action through the card's `act` under `seed` (turn-fold.ts `actSeed`): the patch that takes the
 *  state there (normalized as a turn's would be), the events the act emitted, and what it tells of itself for the
 *  prose. Run once: what it returns is stored as a fact and never computed again. */
export const computeLogicAct = (
  logic: CompiledLogic,
  compiledState: CompiledState,
  currentState: Schema.Json,
  seed: number,
  action: { readonly type: string; readonly payload?: Schema.Json },
): {
  readonly patches: JsonPatch.JsonPatch
  readonly events: readonly string[]
  readonly narrative?: readonly string[]
} => {
  const result = logic.act(currentState, action, seed)
  const patches = compiledState.bakePatch(currentState, result.state, (next, prev) => logic.normalize(next, prev, seed))
  return {
    patches,
    events: result.events ?? [],
    ...(result.narrative?.length && { narrative: result.narrative }),
  }
}

/** A player's own edit: every op lands on a path the shape has, completed as a write by anyone but card.logic is
 *  (state-authority.ts: what card.logic owns under it filled, never moved), a required field is never removed, and the
 *  state after it is valid. Returns the ops to keep, as given but for the owned values they restated (an op that only
 *  restates one is not kept), and the state they leave. Throws StateError. */
export const validateSetFieldPatches = (
  compiledState: CompiledState,
  currentState: Schema.Json,
  patches: readonly JsonPatch.JsonPatchOperation[],
): { readonly patches: JsonPatch.JsonPatch; readonly state: Schema.Json } => {
  let landed = currentState
  const kept: JsonPatch.JsonPatchOperation[] = []
  for (const op of patches) {
    // each op resolves on the state the ops before it leave: through the branch a union holds there
    const targetPath = op.path.endsWith("/-") ? op.path.slice(0, -2) + "/0" : op.path
    const node = compiledState.resolvePointer(targetPath, landed)
    if (!node) throw new StateError({ message: `${op.path}: unknown state path` })
    const next = landOp(compiledState, landed, op, "write")
    if (op.op === "remove" && !node.optional)
      throw new StateError({ message: `${op.path}: cannot remove required state field` })
    if (next.value !== undefined) node.validate(next.value)
    if (next.kept) kept.push(next.kept)
    landed = next.state
  }
  return { patches: kept, state: compiledState.validate(landed) }
}

// An unconstrained JSON schema ({}) is treated as a string by some tool adapters.
const CurrentState = Schema.Union([
  Schema.JsonObject,
  Schema.Array(Schema.Json),
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
]).annotate({
  description:
    'Current state matching stateSpec.schema. Pass the JSON value directly, e.g. {"n":2}, not serialized text.',
})
const WorldSource = {
  stateSpec: Schema.optionalKey(StateSpec),
  /** The card's code (`card.logic`): run in the code sandbox the caller provides. */
  logic: Schema.optionalKey(Schema.String),
}
/** A world as an operation names it: its state's shape and its code, compiled once by `compileWorld`. */
export const WorldSourceInput = Schema.Struct(WorldSource)
const Action = Schema.Struct({ type: Schema.String, payload: Schema.optionalKey(Schema.Json) })

export const WorldActInput = Schema.Struct({
  ...WorldSource,
  state: CurrentState,
  action: Action,
  /** The node the act lands on, and how many acts drew a seed there already: the seed is the next one's. */
  node: Schema.Int,
  actCount: Schema.optionalKey(Schema.Int),
  /** A seed of the caller's: the act runs under it instead of the node's next (a preview, a replay). */
  seed: Schema.optionalKey(Schema.Int),
  /** The node's events so far: the storybook's pure diverts read them with the act's. */
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The storybook and the knots active before the act: its pure diverts settle on the state the act leaves. */
  storybook: Schema.optionalKey(StorybookSpec),
  activeKnots: Schema.optionalKey(Schema.Array(KnotId)),
})
export type WorldActInput = typeof WorldActInput.Type
export const WorldActOutput = Schema.Struct({
  patches: Schema.Array(JsonPatchOp),
  /** The events the act emitted. */
  events: Schema.Array(Schema.String),
  /** The seed it drew, and the node's count with it. */
  seed: Schema.Int,
  actCount: Schema.Int,
  state: Schema.Json,
  derived: Schema.Record(Schema.String, Schema.Json),
  narrative: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The active knots after the act, when a storybook was handed in. */
  activeKnots: Schema.optionalKey(Schema.Array(KnotId)),
})
export type WorldActOutput = typeof WorldActOutput.Type

export const WorldPatchInput = Schema.Struct({
  ...WorldSource,
  state: CurrentState,
  patches: Schema.Array(JsonPatchOp),
})
export type WorldPatchInput = typeof WorldPatchInput.Type
export const WorldStateOutput = Schema.Struct({
  state: Schema.Json,
  derived: Schema.Record(Schema.String, Schema.Json),
})
export type WorldStateOutput = typeof WorldStateOutput.Type

export const WorldHoldsInput = Schema.Struct({
  ...WorldSource,
  state: CurrentState,
  when: Cond,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorldHoldsInput = typeof WorldHoldsInput.Type
export const WorldHoldsOutput = Schema.Struct({ holds: Schema.Boolean })
export type WorldHoldsOutput = typeof WorldHoldsOutput.Type

export const WorldStoryInput = Schema.Struct({
  ...WorldSource,
  storybook: StorybookSpec,
  /** The knots active so far; the storybook's start knots when absent. */
  activeKnots: Schema.optionalKey(Schema.Array(KnotId)),
  state: CurrentState,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorldStoryInput = typeof WorldStoryInput.Type
const CueProbe = Schema.Struct({
  id: Schema.String,
  from: KnotId,
  to: KnotId,
  label: Schema.String,
  cue: Schema.String,
})
export const WorldStoryOutput = Schema.Struct({
  /** The active knots once every pure `when` divert has settled. */
  activeKnots: Schema.Array(KnotId),
  /** The active knots whose own `when` holds: what the narrator would read. */
  knots: Schema.Array(Schema.Struct({ id: KnotId, kind: KnotKind, title: Schema.String, brief: Schema.String })),
  /** The stage switches the active knots declare together, and the stages where two of them disagree. */
  pipeline: PipelinePolicy,
  conflicts: Schema.Array(Schema.Struct({ stage: Schema.Literals(PIPELINE_STAGES), off: KnotId, on: KnotId })),
  /** The cue diverts that may fire from here: a model reads them over a scene (divert.ts). */
  cues: Schema.Array(CueProbe),
})
export type WorldStoryOutput = typeof WorldStoryOutput.Type

/** A card's world compiled once: its state's shape, and its code in the sandbox when it has any. Every operation runs
 *  over one; a request names its world as JSON and is compiled for that request, a caller that keeps a world compiles it
 *  once and runs each operation over it (the SDK's `createWorld`). */
export interface CompiledWorld {
  readonly compiled: CompiledState
  readonly logic: CompiledLogic | undefined
}

/** The world a request names. */
export const compileWorld = (source: {
  readonly stateSpec?: StateSpec
  readonly logic?: string
}): Effect.Effect<CompiledWorld, CapabilityError> =>
  Effect.gen(function* () {
    const compiled = yield* tryCapability("world", "rejected", () => compileState(source.stateSpec))
    if (source.logic === undefined) return { compiled, logic: undefined }
    return { compiled, logic: yield* sandboxedLogic("world", source.logic) }
  })

/** An operation's input with its world given apart. */
export type Over<I> = Omit<I, "stateSpec" | "logic">

/** The world's scope at a state: the state and what its code derives from it. */
export const settledIn = ({ logic }: CompiledWorld, state: Schema.Json): WorldStateOutput => ({
  state,
  derived: logic?.hasDerive ? { ...logic.derive(state) } : {},
})
/** What a condition reads at a state: the state, what is derived, and each field's metadata (a story adds its lore). */
const scopeAt = (world: CompiledWorld, state: Schema.Json): Paths => ({
  ...settledIn(world, state),
  meta: fieldMeta(world.compiled, state),
})

/** Where a storybook stands at a state: pure diverts settled, the knots read, their switches and the cues ahead. */
export const storyAt = (
  spec: StorybookSpec,
  active: readonly KnotId[] | undefined,
  scope: Paths,
  events: readonly string[],
): WorldStoryOutput => {
  const activeKnots = settlePureDiverts(spec, active ?? startKnots(spec), scope, events)
  const byId = new Map(spec.knots.map((k) => [k.id, k]))
  const { policy, conflicts } = mergeKnotPolicies(activeKnots.flatMap((id) => byId.get(id) ?? []))
  return {
    activeKnots: [...activeKnots],
    knots: projectedKnots(spec, activeKnots, scope, events).map((k) => ({
      id: k.id,
      kind: k.kind,
      title: k.title,
      brief: k.brief,
    })),
    pipeline: policy,
    conflicts: [...conflicts],
    cues: [...planDiverts(spec, activeKnots, scope, events).cueProbes],
  }
}

export const actIn = (
  world: CompiledWorld,
  input: Over<WorldActInput>,
): Effect.Effect<WorldActOutput, CapabilityError> =>
  Effect.suspend(() => {
    const { compiled, logic } = world
    if (!logic?.hasAct)
      return Effect.fail(
        new CapabilityError({ capability: "world", code: "rejected", message: "card.logic.act is not declared" }),
      )
    return tryCapability(
      "world",
      (e) => (e instanceof StateError ? "rejected" : "sandbox-fault"),
      () => {
        const actCount = (input.actCount ?? 0) + 1
        const seed = input.seed ?? actSeed(input.node, actCount)
        const out = computeLogicAct(logic, compiled, input.state, seed, input.action)
        const state = applyPatch(input.state, out.patches)
        const events = [...out.events]
        return {
          patches: out.patches,
          events,
          seed,
          actCount,
          ...(out.narrative && { narrative: [...out.narrative] }),
          ...settledIn(world, state),
          ...(input.storybook && {
            activeKnots: storyAt(input.storybook, input.activeKnots, scopeAt(world, state), [
              ...(input.events ?? []),
              ...events,
            ]).activeKnots,
          }),
        }
      },
    )
  })

export const patchIn = (
  world: CompiledWorld,
  input: Over<WorldPatchInput>,
): Effect.Effect<WorldStateOutput, CapabilityError> =>
  tryCapability("world", "rejected", () =>
    settledIn(world, validateSetFieldPatches(world.compiled, input.state, input.patches).state),
  )

export const holdsIn = (
  world: CompiledWorld,
  input: Over<WorldHoldsInput>,
): Effect.Effect<WorldHoldsOutput, CapabilityError> =>
  tryCapability("world", "sandbox-fault", () => ({
    holds: holds(input.when, scopeAt(world, input.state), input.events ?? []),
  }))

export const storyIn = (
  world: CompiledWorld,
  input: Over<WorldStoryInput>,
): Effect.Effect<WorldStoryOutput, CapabilityError> =>
  tryCapability("world", "sandbox-fault", () =>
    storyAt(input.storybook, input.activeKnots, scopeAt(world, input.state), input.events ?? []),
  )

/** An operation over the world its request names. */
const named =
  <I extends { readonly stateSpec?: StateSpec; readonly logic?: string; readonly state: Schema.Json }, A>(
    op: (world: CompiledWorld, input: Over<I>) => Effect.Effect<A, CapabilityError>,
  ) =>
  (input: I): Effect.Effect<A, CapabilityError> =>
    Effect.gen(function* () {
      const world = yield* compileWorld(input)
      if (input.stateSpec)
        yield* world.compiled
          .validateEffect(input.state)
          .pipe(
            Effect.mapError(
              (e) => new CapabilityError({ capability: "world", code: "rejected", message: `state: ${e.message}` }),
            ),
          )
      return yield* op(world, input)
    })

export const worldActOp = /* @__PURE__ */ defineOp({
  name: "world.act",
  title: "Act in a world",
  description: "a player's action through the card's code: the patch, the events, the state after",
  input: WorldActInput,
  output: WorldActOutput,
  effects: {},
  tier: "direct",
  group: "workshop",
  run: named(actIn),
})

export const worldPatchOp = /* @__PURE__ */ defineOp({
  name: "world.patch",
  title: "Edit a world's state",
  description: "a player's own edit, checked against the state's shape",
  input: WorldPatchInput,
  output: WorldStateOutput,
  effects: {},
  tier: "direct",
  group: "workshop",
  run: named(patchIn),
})

export const worldHoldsOp = /* @__PURE__ */ defineOp({
  name: "world.holds",
  title: "Test a condition",
  description: "whether a condition holds at a state",
  input: WorldHoldsInput,
  output: WorldHoldsOutput,
  effects: {},
  tier: "direct",
  group: "workshop",
  run: named(holdsIn),
})

export const worldStoryOp = /* @__PURE__ */ defineOp({
  name: "world.story",
  title: "Where a storybook stands",
  description: "where a storybook stands at a state: its active knots, their stage switches, the cues ahead",
  input: WorldStoryInput,
  output: WorldStoryOutput,
  effects: {},
  tier: "direct",
  group: "workshop",
  run: named(storyIn),
})
