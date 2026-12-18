// How an SDK call runs: on the caller's models in process (the capability's own `live`, routed as a story routes its
// calls: runtime capabilities/router.ts), or on a tavern over the wire (remote.ts), chosen by what the call is handed.
// The faces are drawn from here: the Effect one as it is, the plain one as a Promise (or a value, for work that asks
// no model and stays in process).
import type { CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { DoorName } from "@effect-tavern/runtime/src/capabilities/doors.ts"
import {
  CapabilityError,
  CodeSandbox,
  type CapabilityName,
  type ModelRouter,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import { routed, type RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { Cause, Effect, Exit, Schema } from "effect"
import { decisionOf, modelOf, type BoundDecision, type ModelLike } from "./model.ts"
import { capabilityOf, door, isTavern, type Tavern } from "./remote.ts"

/** The QuickJS sandbox a card's code runs in (`@effect-tavern/sdk/sandbox`). */
export type Sandbox = CodeSandbox["Service"]

/** Where work that asks a model runs: on `model`, the caller's own (one for every stage, or one per stage), or a
 *  tavern's. A decision model, when given, runs the pre-checks; `cadence` says how the calls run for the prompt cache
 *  (alone by default); the sandbox runs a card's code given as source. A tavern brings its own of each. */
export interface ModelCall {
  readonly model: ModelLike | Tavern | ((slot: Phase) => ModelLike)
  readonly decision?: ModelLike | BoundDecision
  readonly cadence?: CallCadence
  readonly sandbox?: Sandbox
}

/** Where work that asks no model runs: in process (with the sandbox for a card's code), or on a tavern. */
export interface PureCall {
  readonly tavern?: Tavern
  readonly sandbox?: Sandbox
}

/** A plain call's way to cancel. */
export interface Cancel {
  readonly signal?: AbortSignal
}

const ON = new Set(["model", "decision", "cadence", "sandbox", "tavern", "signal"])
/** The call's own input, without where it runs. */
export const inputOf = <I>(call: object): I => Object.fromEntries(Object.entries(call).filter(([k]) => !ON.has(k))) as I

const routeOf = (
  on: Omit<ModelCall, "model"> & { readonly model: ModelLike | ((slot: Phase) => ModelLike) },
): RouteModels => {
  const { model } = on
  return {
    model: typeof model === "function" ? (slot) => modelOf(model(slot)) : modelOf(model),
    ...(on.decision && { decision: decisionOf(on.decision) }),
    ...(on.cadence && { cadence: on.cadence }),
  }
}

/** `work` on the caller's own models, with its sandbox when it has one. */
export const onModels = <A, E>(
  call: Omit<ModelCall, "model"> & { readonly model: ModelLike | ((slot: Phase) => ModelLike) },
  work: Effect.Effect<A, E, ModelRouter>,
): Effect.Effect<A, E> => routed(work, routeOf(call), call.sandbox)

/** A capability's input schema: what a caller sends is its JSON form, read as a tavern reads it. */
export type Codec = Schema.Top & Schema.Constraint & { readonly DecodingServices: never }

/** The call's input read with its capability's schema, exactly its fields, as a tavern's door reads it: a refusal
 *  names the door and what was wrong. */
export const decoded = <S extends Codec>(
  name: DoorName | CapabilityName,
  schema: S,
  input: unknown,
): Effect.Effect<S["Type"], CapabilityError> =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(
      (e) =>
        new CapabilityError({ capability: capabilityOf(name), code: "rejected", message: `${name}: ${e.message}` }),
    ),
  )

/** Work that asks a model, on the caller's models or on a tavern. */
export const asking = <S extends Codec, O>(
  name: DoorName,
  schema: S,
  call: S["Encoded"] & ModelCall,
  run: (input: S["Type"]) => Effect.Effect<O, CapabilityError, ModelRouter>,
): Effect.Effect<O, CapabilityError> => {
  const input = inputOf<S["Encoded"]>(call)
  const { model } = call
  if (isTavern(model)) return door<O>(model, name, input)
  return onModels({ ...call, model }, Effect.flatMap(decoded(name, schema, input), run))
}

/** Work that asks no model, in process or on a tavern. */
export const pure = <S extends Codec, O>(
  name: DoorName,
  schema: S,
  call: S["Encoded"] & PureCall,
  run: (input: S["Type"]) => Effect.Effect<O, CapabilityError>,
): Effect.Effect<O, CapabilityError> => {
  const input = inputOf<S["Encoded"]>(call)
  if (call.tavern) return door<O>(call.tavern, name, input)
  const work = Effect.flatMap(decoded(name, schema, input), run)
  return call.sandbox ? Effect.provideService(work, CodeSandbox, call.sandbox) : work
}

/** An Effect as a Promise, cancelled by the caller's signal; it rejects with the failure itself. */
export const promised = <A, E>(effect: Effect.Effect<A, E>, { signal }: Cancel = {}): Promise<A> =>
  Effect.runPromise(effect, signal ? { signal } : undefined)

/** Work that never waits, as its value; it throws the failure itself. */
export const settled = <A, E>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSyncExit(effect)
  if (Exit.isSuccess(exit)) return exit.value
  throw Cause.squash(exit.cause)
}
