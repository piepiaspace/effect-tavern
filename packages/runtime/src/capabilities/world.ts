// The world: a card's world with no model and no story. Its state shape and starting state, what its code derives
// and does on a player's action (in the code sandbox), whether a condition holds at a state, a player's own edit
// checked against the shape and against what card.logic alone writes, and where its storybook stands: the active knots
// once pure diverts settle, each knot with why it stands there, their stage switches and any conflict between them. Cue diverts need a model and are the
// divert capability's (divert.ts). A story settles its turns through the same parts (derived.ts, session.ts). The
// catalog's operations over them are world-ops.ts.
import { Effect, JsonPatch, Schema } from "effect"
import { Cond, holds, type State as Paths } from "../cond.ts"
import { evaluateCondition, labels } from "../phrase.ts"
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
  settleDiverts,
  settlePureDiverts,
  startKnots,
  StorybookSpec,
} from "../storybook.ts"
import { CapabilityError, sandboxedLogic, tryCapability } from "./env.ts"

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
  let patches: JsonPatch.JsonPatch
  try {
    patches = compiledState.bakePatch(currentState, result.state, (next, prev) => logic.normalize(next, prev, seed))
  } catch (e) {
    if (!(e instanceof StateError)) throw e
    throw new StateError({
      message: `card.logic.act left a state its shape refuses: ${e.message}`,
      ...(e.path !== undefined && { path: e.path }),
    })
  }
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
    'Current state matching stateSpec.schema. Pass the JSON value directly, e.g. {"n":2}, not serialized text. Leave it out for the initial state.',
})
const WorldSource = {
  stateSpec: Schema.optionalKey(StateSpec),
  /** The card's code (`card.logic`): run in the code sandbox the caller provides. */
  logic: Schema.optionalKey(Schema.String),
}
/** A world as an operation names it: its state's shape and its code, compiled once by `compileWorld`. */
export const WorldSourceInput = Schema.Struct(WorldSource)
const Action = Schema.Struct({ type: Schema.String, payload: Schema.optionalKey(Schema.Json) })
/** The knots active before the call. A storybook always has one active (an end knot stays), so the list is never
 *  empty: leave it out to start from the start knots. */
const ActiveKnots = Schema.Array(KnotId).annotate({
  description:
    "The knots active before this call, as the last call returned them. Leave it out to start from the start knots; never empty, since a storybook always has a knot active.",
})

export const WorldActInput = Schema.Struct({
  ...WorldSource,
  state: Schema.optionalKey(CurrentState),
  action: Action,
  /** The node the act lands on, and how many acts drew a seed there already: the seed is the next one's. */
  node: Schema.Int,
  actCount: Schema.optionalKey(Schema.Int),
  /** A seed of the caller's: the act runs under it instead of the node's next (a preview, a replay). */
  seed: Schema.optionalKey(Schema.Int),
  /** The node's events so far: the storybook's pure diverts read them with the act's. */
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The storybook: its pure diverts settle on the state the act leaves. */
  storybook: Schema.optionalKey(StorybookSpec),
  activeKnots: Schema.optionalKey(ActiveKnots),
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
  state: Schema.optionalKey(CurrentState),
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
  state: Schema.optionalKey(CurrentState),
  when: Cond,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorldHoldsInput = typeof WorldHoldsInput.Type
export const WorldHoldsOutput = Schema.Struct({ holds: Schema.Boolean })
export type WorldHoldsOutput = typeof WorldHoldsOutput.Type

export const WorldStoryInput = Schema.Struct({
  ...WorldSource,
  storybook: StorybookSpec,
  activeKnots: Schema.optionalKey(ActiveKnots),
  state: Schema.optionalKey(CurrentState),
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
/** A condition as it reads here: in words, whether it holds, and each part with the value it read (a part never reached
 *  is `skipped`); prompt.narrate's `omitted` explains a left-out fragment the same way. */
const Reading = {
  whenText: Schema.String,
  whenResult: Schema.Boolean,
  whenDetails: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      label: Schema.String,
      expr: Schema.String,
      passed: Schema.Boolean,
      actual: Schema.optionalKey(Schema.Json),
      skipped: Schema.optionalKey(Schema.Boolean),
    }),
  ),
}
type Reading = { readonly [K in keyof typeof Reading]: (typeof Reading)[K]["Type"] }
/** How a knot stands after this call. */
const Standing = Schema.Literals(["start", "kept", "entered", "left", "unreached"]).annotate({
  description:
    "start: a start knot, no activeKnots given; kept: given active, none of its diverts fired, so it stays; entered: a divert brought it here; left: one of its own diverts fired; unreached: not active in this call, so its diverts were not read",
})
const KnotReading = Schema.Struct({
  id: KnotId,
  kind: KnotKind,
  title: Schema.String,
  brief: Schema.String,
  standing: Standing,
  /** The knots whose diverts brought it here. */
  from: Schema.optionalKey(Schema.Array(KnotId)),
  /** Whether the narrator reads its brief: it is active and its own `when`, if any, holds. */
  read: Schema.Boolean,
  /** Its own `when` as it reads here: it gates the reading only and never moves the story. */
  when: Schema.optionalKey(Schema.Struct(Reading)),
  /** Each divert: its `when` in words, or the cue a model reads after the scene; on a knot that stood active in this
   *  call, also how its `when` read and whether it fired. */
  diverts: Schema.Array(
    Schema.Struct({
      to: KnotId,
      fired: Schema.optionalKey(Schema.Boolean),
      cue: Schema.optionalKey(Schema.String),
      ...Schema.Struct(Reading).mapFields((f) => ({
        whenText: Schema.optionalKey(f.whenText),
        whenResult: Schema.optionalKey(f.whenResult),
        whenDetails: Schema.optionalKey(f.whenDetails),
      })).fields,
    }),
  ),
})
export const WorldStoryOutput = Schema.Struct({
  /** The active knots once every pure `when` divert has settled: pass them as the next call's activeKnots. */
  activeKnots: Schema.Array(KnotId),
  /** Every knot of the storybook, with how it stands and why. */
  knots: Schema.Array(KnotReading),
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
export type Over<I> = Omit<I, "stateSpec" | "logic" | "card">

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

/** The knots a call starts from: those it names, each a knot of the storybook, or the start knots when it names none.
 *  A storybook always has a knot active (applyDiverts keeps a knot until a divert of its own fires, and an end knot has
 *  none), so an empty list is no place a story can be: refused, never read as a storybook that has stopped. */
const startingFrom = (
  spec: StorybookSpec,
  given: readonly KnotId[] | undefined,
): Effect.Effect<readonly KnotId[], CapabilityError> => {
  const refused = (message: string) =>
    Effect.fail(new CapabilityError({ capability: "world", code: "rejected", message: `activeKnots ${message}` }))
  if (given === undefined) return Effect.succeed(startKnots(spec))
  if (!given.length)
    return refused(
      "is empty, but a storybook always has a knot active: pass the activeKnots the last call returned, or leave it out to start from the start knots",
    )
  const known = spec.knots.map((k) => k.id)
  const unknown = given.filter((id) => !known.includes(id))
  return unknown.length
    ? refused(`names ${unknown.join(", ")}, not a knot of this storybook: its knots are ${known.join(", ")}`)
    : Effect.succeed(given)
}

/** Where a storybook stands at a state, and why: pure diverts settled from the knots given (the start knots when none
 *  are), every knot with how it stands, its own `when` and each divert's as they read here, the active knots' switches
 *  and the cues ahead. */
export const storyAt = (
  world: CompiledWorld,
  spec: StorybookSpec,
  given: readonly KnotId[] | undefined,
  state: Schema.Json,
  events: readonly string[],
): WorldStoryOutput => {
  const scope = scopeAt(world, state)
  const { active, fired } = settleDiverts(spec, given ?? startKnots(spec), scope, events)
  const byId = new Map(spec.knots.map((k) => [k.id, k]))
  const { policy, conflicts } = mergeKnotPolicies(active.flatMap((id) => byId.get(id) ?? []))
  const read = new Set(projectedKnots(spec, active, scope, events).map((k) => k.id))
  const by = labels(world.compiled)
  const reading = (when: Cond): Reading => {
    const { expr, passed, details } = evaluateCondition(when, scope, by, events)
    return {
      whenText: expr,
      whenResult: passed,
      whenDetails: details.map(({ path, label, expr, passed, actual, skipped }) => ({
        path,
        label,
        expr,
        passed,
        ...(actual !== undefined && { actual: actual as Schema.Json }),
        ...(skipped && { skipped }),
      })),
    }
  }
  return {
    activeKnots: [...active],
    knots: spec.knots.map((k) => {
      const from = [...new Set(fired.filter((f) => f.to === k.id).map((f) => f.from))]
      const standing = active.includes(k.id)
        ? from.length
          ? "entered"
          : given
            ? "kept"
            : "start"
        : fired.some((f) => f.from === k.id)
          ? "left"
          : "unreached"
      return {
        id: k.id,
        kind: k.kind,
        title: k.title,
        brief: k.brief,
        standing,
        ...(from.length && { from }),
        read: read.has(k.id),
        ...(k.when && { when: reading(k.when) }),
        // a knot never active here moved nothing: its diverts say where they lead, not how they read
        diverts: (k.diverts ?? []).map((d) => ({
          to: d.to,
          ...(standing !== "unreached" && { fired: fired.some((f) => f.from === k.id && f.to === d.to) }),
          ...(d.cue !== undefined && { cue: d.cue }),
          ...(d.when && (standing === "unreached" ? { whenText: reading(d.when).whenText } : reading(d.when))),
        })),
      }
    }),
    pipeline: policy,
    conflicts: [...conflicts],
    cues: [...planDiverts(spec, active, scope, events).cueProbes],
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
    const book = input.storybook
    return Effect.flatMap(book ? startingFrom(book, input.activeKnots) : Effect.succeed([]), (knots) =>
      tryCapability(
        "world",
        (e) => (e instanceof StateError ? "rejected" : "sandbox-fault"),
        () => {
          const actCount = (input.actCount ?? 0) + 1
          const seed = input.seed ?? actSeed(input.node, actCount)
          const before = input.state ?? compiled.initial
          const out = computeLogicAct(logic, compiled, before, seed, input.action)
          const state = applyPatch(before, out.patches)
          const events = [...out.events]
          return {
            patches: out.patches,
            events,
            seed,
            actCount,
            ...(out.narrative && { narrative: [...out.narrative] }),
            ...settledIn(world, state),
            ...(book && {
              activeKnots: [
                ...settlePureDiverts(book, knots, scopeAt(world, state), [...(input.events ?? []), ...events]),
              ],
            }),
          }
        },
      ),
    )
  })

export const patchIn = (
  world: CompiledWorld,
  input: Over<WorldPatchInput>,
): Effect.Effect<WorldStateOutput, CapabilityError> =>
  tryCapability("world", "rejected", () =>
    settledIn(
      world,
      validateSetFieldPatches(world.compiled, input.state ?? world.compiled.initial, input.patches).state,
    ),
  )

export const holdsIn = (
  world: CompiledWorld,
  input: Over<WorldHoldsInput>,
): Effect.Effect<WorldHoldsOutput, CapabilityError> =>
  tryCapability("world", "sandbox-fault", () => ({
    holds: holds(input.when, scopeAt(world, input.state ?? world.compiled.initial), input.events ?? []),
  }))

export const storyIn = (
  world: CompiledWorld,
  input: Over<WorldStoryInput>,
): Effect.Effect<WorldStoryOutput, CapabilityError> =>
  Effect.flatMap(startingFrom(input.storybook, input.activeKnots), () =>
    tryCapability("world", "sandbox-fault", () =>
      storyAt(world, input.storybook, input.activeKnots, input.state ?? world.compiled.initial, input.events ?? []),
    ),
  )
