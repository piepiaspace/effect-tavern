// WorldEngine: a card's world with no model and no story. Its state shape and starting state, what its code derives
// and does on a player's action (in the code sandbox), whether a condition holds at a state, and a player's own edit
// checked against the shape. A story settles its turns through the same parts (derived.ts, session.ts).
import { Context, Effect, JsonPatch, Option, Schema } from "effect"
import { Cond, holds } from "../cond.ts"
import { applyPatch, compileState, JsonPatchOp, StateError, StateSpec, type CompiledState } from "../state.ts"
import { compileCardLogic, type CompiledLogic } from "../state-check.ts"
import { CapabilityError, CodeSandbox } from "./env.ts"

/** A player's action through the card's `act`: the patch that takes the state there (normalized as a turn's would
 *  be), the turn's events with the action's appended, and the act's count on the node. The seed is the node's and the
 *  count's, so a replay draws the same. */
export const computeLogicAct = (
  logic: CompiledLogic,
  compiledState: CompiledState,
  currentState: Schema.Json,
  turn: { readonly events: readonly string[]; readonly actSeq?: number },
  nodeId: number,
  action: { readonly type: string; readonly payload?: Schema.Json },
): {
  readonly patches: JsonPatch.JsonPatch
  readonly events: readonly string[]
  readonly actSeq: number
} => {
  const actSeq = (turn.actSeq ?? 0) + 1
  const seed = (((nodeId + 1) * 2654435761) ^ (actSeq * 1013904223)) >>> 0
  const result = logic.act(currentState, action, seed)
  const patches = compiledState.bakePatch(currentState, result.state, (next, prev) => logic.normalize(next, prev, seed))
  const events = result.events?.length ? [...turn.events, ...result.events] : turn.events
  return { patches, events, actSeq }
}

/** A player's own edit: every op lands on a path the shape has, a required field is never removed, and the state after
 *  it is valid. Throws StateError. */
export const validateSetFieldPatches = (
  compiledState: CompiledState,
  currentState: Schema.Json,
  patches: readonly JsonPatch.JsonPatchOperation[],
): void => {
  for (const op of patches) {
    const targetPath = op.path.endsWith("/-") ? op.path.slice(0, -2) + "/0" : op.path
    const node = compiledState.resolvePointer(targetPath)
    if (!node) throw new StateError({ message: `${op.path}: unknown state path` })
    if (op.op === "remove" && !node.optional)
      throw new StateError({ message: `${op.path}: cannot remove required state field` })
    if ((op.op === "add" || op.op === "replace") && node.validate) node.validate(op.value)
  }
  compiledState.validate(applyPatch(currentState, patches))
}

const WorldSource = {
  stateSpec: Schema.optionalKey(StateSpec),
  /** The card's code (`card.logic`): run in the code sandbox the caller provides. */
  logic: Schema.optionalKey(Schema.String),
}
const Action = Schema.Struct({ type: Schema.String, payload: Schema.optionalKey(Schema.Json) })

export const WorldActInput = Schema.Struct({
  ...WorldSource,
  state: Schema.Json,
  action: Action,
  /** The node the act lands on, and the acts already taken there: the seed. */
  node: Schema.Int,
  actSeq: Schema.optionalKey(Schema.Int),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorldActInput = typeof WorldActInput.Type
export const WorldActOutput = Schema.Struct({
  patches: Schema.Array(JsonPatchOp),
  events: Schema.Array(Schema.String),
  actSeq: Schema.Int,
  state: Schema.Json,
  derived: Schema.Record(Schema.String, Schema.Json),
})
export type WorldActOutput = typeof WorldActOutput.Type

export const WorldPatchInput = Schema.Struct({ ...WorldSource, state: Schema.Json, patches: Schema.Array(JsonPatchOp) })
export type WorldPatchInput = typeof WorldPatchInput.Type
export const WorldStateOutput = Schema.Struct({
  state: Schema.Json,
  derived: Schema.Record(Schema.String, Schema.Json),
})
export type WorldStateOutput = typeof WorldStateOutput.Type

export const WorldHoldsInput = Schema.Struct({
  ...WorldSource,
  state: Schema.Json,
  when: Cond,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorldHoldsInput = typeof WorldHoldsInput.Type
export const WorldHoldsOutput = Schema.Struct({ holds: Schema.Boolean })
export type WorldHoldsOutput = typeof WorldHoldsOutput.Type

const refused = (code: "rejected" | "sandbox-fault") => (e: unknown) =>
  new CapabilityError({ capability: "world", code, message: e instanceof Error ? e.message : String(e) })

/** The world a request names: its shape, and its code compiled in the sandbox when it has any. */
const worldFor = (source: { readonly stateSpec?: StateSpec; readonly logic?: string }) =>
  Effect.gen(function* () {
    const compiled = yield* Effect.try({ try: () => compileState(source.stateSpec), catch: refused("rejected") })
    if (source.logic === undefined) return { compiled, logic: undefined }
    const sandbox = yield* Effect.serviceOption(CodeSandbox)
    if (Option.isNone(sandbox))
      return yield* new CapabilityError({
        capability: "world",
        code: "sandbox-fault",
        message: "the card's code runs in a code sandbox; none was provided",
      })
    const logic = yield* Effect.try({
      try: () => compileCardLogic(source.logic!, sandbox.value.preparePure),
      catch: refused("sandbox-fault"),
    })
    return { compiled, logic }
  })

/** The world's scope at a state: the state and what its code derives from it. */
const settled = (logic: CompiledLogic | undefined, state: Schema.Json): WorldStateOutput => ({
  state,
  derived: logic?.hasDerive ? { ...logic.derive(state) } : {},
})

export const worldAct = (input: WorldActInput): Effect.Effect<WorldActOutput, CapabilityError> =>
  Effect.gen(function* () {
    const { compiled, logic } = yield* worldFor(input)
    if (!logic?.hasAct)
      return yield* new CapabilityError({
        capability: "world",
        code: "rejected",
        message: "card.logic.act is not declared",
      })
    return yield* Effect.try({
      try: () => {
        const out = computeLogicAct(
          logic,
          compiled,
          input.state,
          { events: input.events ?? [], actSeq: input.actSeq },
          input.node,
          input.action,
        )
        return { ...out, events: [...out.events], ...settled(logic, applyPatch(input.state, out.patches)) }
      },
      catch: (e) => refused(e instanceof StateError ? "rejected" : "sandbox-fault")(e),
    })
  })

export const worldPatch = (input: WorldPatchInput): Effect.Effect<WorldStateOutput, CapabilityError> =>
  Effect.gen(function* () {
    const { compiled, logic } = yield* worldFor(input)
    return yield* Effect.try({
      try: () => {
        validateSetFieldPatches(compiled, input.state, input.patches)
        return settled(logic, applyPatch(input.state, input.patches))
      },
      catch: refused("rejected"),
    })
  })

export const worldHolds = (input: WorldHoldsInput): Effect.Effect<WorldHoldsOutput, CapabilityError> =>
  Effect.gen(function* () {
    const { logic } = yield* worldFor(input)
    const scope = settled(logic, input.state)
    return { holds: holds(input.when, scope, input.events ?? []) }
  })

export class WorldEngine extends Context.Service<
  WorldEngine,
  {
    readonly act: (input: WorldActInput) => Effect.Effect<WorldActOutput, CapabilityError>
    readonly patch: (input: WorldPatchInput) => Effect.Effect<WorldStateOutput, CapabilityError>
    readonly holds: (input: WorldHoldsInput) => Effect.Effect<WorldHoldsOutput, CapabilityError>
  }
>()("tavern/WorldEngine") {
  static readonly live: WorldEngine["Service"] = { act: worldAct, patch: worldPatch, holds: worldHolds }
}

const run = <A>(effect: Effect.Effect<A, CapabilityError>, sandbox?: CodeSandbox["Service"]): Promise<A> =>
  Effect.runPromise(sandbox ? Effect.provideService(effect, CodeSandbox, sandbox) : effect)

export const act = (input: WorldActInput, sandbox?: CodeSandbox["Service"]): Promise<WorldActOutput> =>
  run(WorldEngine.live.act(input), sandbox)
export const patch = (input: WorldPatchInput, sandbox?: CodeSandbox["Service"]): Promise<WorldStateOutput> =>
  run(WorldEngine.live.patch(input), sandbox)
export const holdsAt = (input: WorldHoldsInput, sandbox?: CodeSandbox["Service"]): Promise<WorldHoldsOutput> =>
  run(WorldEngine.live.holds(input), sandbox)
