// How an SDK call that asks a model runs: on the caller's models in process (the catalog operation, routed as a story
// routes its calls: runtime capabilities/router.ts), or on a tavern over the wire (remote.ts), chosen by what the call
// is handed. The only module of the SDK's capability faces that binds a model's driver (model.ts).
import type { CallCadence } from "@effect-tavern/provider/src/cache.ts"
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/connection-errors.ts"
import { COMPANION_AGENTS } from "@effect-tavern/runtime/src/agents/companions.ts"
import { resolveAgents } from "@effect-tavern/runtime/src/agents/index.ts"
import {
  asCapabilityError,
  capabilityOf,
  type CapabilityError,
  type ModelRouter,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CatalogOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { routed, type RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { toRejected } from "@effect-tavern/runtime/src/rejected.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { RolesInput, rolesOf } from "@effect-tavern/runtime/src/story-agents.ts"
import { Effect, Schema } from "effect"
import { decisionOf, modelOf, type BoundDecision, type DecisionSpec, type ModelLike } from "./model.ts"
import { isTavern, type Tavern } from "./remote.ts"
import { inputOf, onTavernAs, stripUndefined, through, type Compiled, type Sandbox } from "./run.ts"

/** Where work that asks a model runs: on `model`, the caller's own (one for every stage, or one per stage), or a
 *  tavern's. A decision model, when given, runs the pre-checks; `cadence` says how the calls run for the prompt cache
 *  (alone by default); the sandbox runs a card's code given as source. A tavern brings its own models, roles and
 *  sandbox and takes the cadence. */
export interface ModelCall {
  readonly model: ModelLike | Tavern | ((slot: Phase, task?: string, agentRef?: string) => ModelLike)
  readonly decision?: DecisionSpec | BoundDecision
  readonly cadence?: CallCadence
  readonly sandbox?: Sandbox
  /** The roles that do the work: the player's settings by role id, the Hats those name, and the card whose companions
   *  its theaters name. The ones that ship, as they are, when absent. */
  readonly roles?: typeof RolesInput.Encoded
}

type OwnModels = Omit<ModelCall, "model"> & {
  readonly model: ModelLike | ((slot: Phase, task?: string, agentRef?: string) => ModelLike)
}

const decodeRoles = Schema.decodeUnknownSync(RolesInput, { onExcessProperty: "error" })
/** The roles a call names, with the companions that ship among them, as a tavern's own roster has them. */
const rosterOf = (raw: typeof RolesInput.Encoded) => {
  const roles = decodeRoles(stripUndefined(raw))
  const named = rolesOf(roles)
  const agents = { ...named.agents(), ...resolveAgents(roles.settings ?? {}, COMPANION_AGENTS) }
  return { ...named, agents: () => agents }
}

/** Why what a call was handed cannot be used: a connection's own failure, or a refusal. */
const refusalOf = (e: unknown) => (e instanceof NoModel || e instanceof ConnectionError ? e : toRejected(e))

const routeOf = (on: OwnModels): RouteModels => {
  const { model } = on
  return {
    model:
      typeof model === "function"
        ? (slot, task, agentRef) => {
            try {
              return modelOf(model(slot, task, agentRef))
            } catch (e) {
              throw refusalOf(e)
            }
          }
        : modelOf(model),
    ...(on.decision && { decision: decisionOf(on.decision) }),
    ...(on.cadence && { cadence: on.cadence }),
    ...(on.roles && rosterOf(on.roles)),
  }
}
/** The input of work that asks a model: what the call hands in, without the roles it runs as. */
export const askedOf = ({ roles: _roles, ...call }: object & { readonly roles?: unknown }) => inputOf<object>(call)

/** The operation's call on the caller's own models, with its sandbox when it has one. The models and the roles are read
 *  when it runs: what is wrong with them fails it, and nothing throws where it is made. */
export const run = <In extends CatalogOp["input"], I, O>(
  d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
  call: OwnModels,
  compiled?: Compiled,
): Effect.Effect<O, CapabilityError> =>
  Effect.try({ try: () => routeOf(call), catch: (e) => asCapabilityError(capabilityOf(d.name))(refusalOf(e)) }).pipe(
    Effect.flatMap((models) => routed(through(d, askedOf(call), compiled), models, call.sandbox)),
  )

/** An operation's Effect face for work that asks a model, on the caller's models or on a tavern (with its cadence). */
export const asking =
  <In extends CatalogOp["input"], I, O>(
    d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
    compiled?: Compiled,
  ) =>
  (call: In["Encoded"] & ModelCall): Effect.Effect<O, CapabilityError> => {
    const { model } = call
    if (isTavern(model)) return onTavernAs<O>(model, d.name, askedOf(call), compiled, call.cadence)
    return run(d, { ...call, model }, compiled)
  }
