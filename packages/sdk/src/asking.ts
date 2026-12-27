// How an SDK call that asks a model runs: on the caller's models in process (the catalog operation, routed as a story
// routes its calls: runtime capabilities/router.ts), or on a tavern over the wire (remote.ts), chosen by what the call
// is handed. The only module of the SDK's capability faces that binds a model's driver (model.ts).
import type { CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { CapabilityError, ModelRouter } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CatalogOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { routed, type RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { Effect } from "effect"
import { decisionOf, modelOf, type BoundDecision, type DecisionSpec, type ModelLike } from "./model.ts"
import { isTavern, type Tavern } from "./remote.ts"
import { inputOf, onTavernAs, through, type Compiled, type Sandbox } from "./run.ts"

/** Where work that asks a model runs: on `model`, the caller's own (one for every stage, or one per stage), or a
 *  tavern's. A decision model, when given, runs the pre-checks; `cadence` says how the calls run for the prompt cache
 *  (alone by default); the sandbox runs a card's code given as source. A tavern brings its own models and sandbox and
 *  takes the cadence. */
export interface ModelCall {
  readonly model: ModelLike | Tavern | ((slot: Phase, task?: string, agentRef?: string) => ModelLike)
  readonly decision?: DecisionSpec | BoundDecision
  readonly cadence?: CallCadence
  readonly sandbox?: Sandbox
}

type OwnModels = Omit<ModelCall, "model"> & {
  readonly model: ModelLike | ((slot: Phase, task?: string, agentRef?: string) => ModelLike)
}

const routeOf = (on: OwnModels): RouteModels => {
  const { model } = on
  return {
    model:
      typeof model === "function" ? (slot, task, agentRef) => modelOf(model(slot, task, agentRef)) : modelOf(model),
    ...(on.decision && { decision: decisionOf(on.decision) }),
    ...(on.cadence && { cadence: on.cadence }),
  }
}

/** `work` on the caller's own models, with its sandbox when it has one. */
const onModels = <A, E>(call: OwnModels, work: Effect.Effect<A, E, ModelRouter>): Effect.Effect<A, E> =>
  routed(work, routeOf(call), call.sandbox)

/** The operation's call on the caller's own models. */
export const run = <In extends CatalogOp["input"], I, O>(
  d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
  call: OwnModels,
  compiled?: Compiled,
) => onModels(call, through(d, inputOf<object>(call), compiled))

/** An operation's Effect face for work that asks a model, on the caller's models or on a tavern (with its cadence). */
export const asking =
  <In extends CatalogOp["input"], I, O>(
    d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
    compiled?: Compiled,
  ) =>
  (call: In["Encoded"] & ModelCall): Effect.Effect<O, CapabilityError> => {
    const { model } = call
    if (isTavern(model)) return onTavernAs<O>(model, d.name, inputOf(call), compiled, call.cadence)
    return run(d, { ...call, model }, compiled)
  }
