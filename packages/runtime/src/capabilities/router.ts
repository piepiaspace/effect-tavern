// A ModelRouter is pipeline/calls.ts bound to the run: each call reports through the run's `TraceSinkRef` and stops
// with its `TurnSignalRef`. A story binds its own calls (with its refusal memory and the scene a pass exposes); a
// caller outside any story binds the models it hands in.
import { CallCadenceRef, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { BoundDecision } from "@effect-tavern/provider/src/decide.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { Effect } from "effect"
import type { Hat } from "../fragment.ts"
import type { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import { makeBlockedBackoff } from "../pipeline/backoff.ts"
import { callsFor } from "../pipeline/calls.ts"
import type { CallEmit } from "../pipeline/events.ts"
import type { PipelineStage } from "../plan.ts"
import type { Phase } from "../session.ts"
import { CodeSandbox, ModelRouter, TraceSinkRef, TurnSignalRef, type ModelRouteSlot } from "./env.ts"

const unobserved = () => () => {}

/** The run's reporting, as a call reports. */
const runEmit = Effect.gen(function* () {
  const sink = yield* TraceSinkRef
  const signal = yield* TurnSignalRef
  return Object.assign((e: Parameters<CallEmit>[0]) => sink.emit(e as never), {
    observe: sink.observe ?? unobserved,
    signal,
    stopped: signal.stopped,
  })
})

/** What a story's run knows of a pass that a capability does not: the node its scene is, the branch before it, and
 *  whether the player asked for the run (backoff.ts); and the models it already resolved for this work. */
export interface RouteHost {
  readonly scene?: { readonly node: NodeId; readonly path: readonly Turn[]; readonly asked?: boolean }
  readonly resolved?: Partial<Record<ModelRouteSlot, Model>>
  /** The stage of the turn's plan this work belongs to, when the plan closes it (plan.ts): no call may leave. */
  readonly closed?: PipelineStage
}

/** The model boundary of work the turn's plan closes: every call is a defect. The pipeline asks none; this is where
 *  that is asserted, whatever the work would have done. */
const closedRouter = (stage: PipelineStage): ModelRouter["Service"] => {
  // oxlint-disable-next-line tavern/no-effect-die -- the plan closed this work, so the pipeline asks no model here
  const refuse = () => Effect.die(new Error(`the turn's plan closes ${stage}: no model may be asked`))
  return {
    modelFor: refuse,
    decision: refuse,
    hasDecision: () => false,
    hat: () => undefined,
    object: refuse,
    decide: refuse,
    native: refuse,
  }
}

export const routerOf = (calls: ReturnType<typeof callsFor>, host: RouteHost = {}): ModelRouter["Service"] =>
  host.closed ? closedRouter(host.closed) : openRouter(calls, host)

const openRouter = (calls: ReturnType<typeof callsFor>, host: RouteHost): ModelRouter["Service"] => ({
  agents: calls.agents,
  cardId: calls.cardId,
  modelFor: (slot, about) =>
    host.resolved?.[slot]
      ? Effect.succeed(host.resolved[slot])
      : Effect.flatMap(runEmit, (emit) => calls.resolveModel(slot, emit, about)),
  decision: (slot) => Effect.flatMap(runEmit, (emit) => calls.resolveDecision(slot, emit)),
  hasDecision: calls.hasDecision,
  hat: calls.hatOf,
  object: (slot, schema, messages, about) =>
    Effect.flatMap(runEmit, (emit) =>
      calls.obj(emit, slot, schema, messages, {
        ...about,
        ...(about?.resolved === undefined && host.resolved?.[slot] && { resolved: host.resolved[slot] }),
      }),
    ),
  decide: (slot, state, questions, read, options: Parameters<ModelRouter["Service"]["decide"]>[4] = {}) => {
    const { exposure, ...rest } = options
    return Effect.flatMap(runEmit, (emit) =>
      calls.decisionPass(emit, slot, state, questions, read, {
        ...rest,
        fullText: exposure && host.scene ? { ...host.scene, scope: exposure } : undefined,
      }),
    )
  },
  native: (slot, messages, options, about) =>
    Effect.flatMap(runEmit, (emit) =>
      calls.native(emit, slot, messages, { ...options, stop: options.stop ?? emit.signal }, about),
    ),
})

/** The models an outside caller hands in: one for every slot, or one per slot (with the work and the role that asks); a
 *  decision model and hats optional.
 *  Their wire exchanges are the caller's own to watch (a connection binds its observer, provider connection.ts). */
export interface RouteModels {
  readonly model: Model | ((slot: Phase, work?: string, agentRef?: string) => Model)
  readonly agents?: ModelRouter["Service"]["agents"]
  readonly cardId?: string
  readonly decision?: BoundDecision
  readonly hat?: (id: string) => Hat | undefined
  /** How the calls run, for the prompt cache (provider cache.ts): alone by default; `session` inside an app's own
   *  conversation, `burst` in a short loop. */
  readonly cadence?: CallCadence
}

/** A router over models handed in, with no story around it. */
export const routeModels = ({ model, decision, hat, agents, cardId }: RouteModels): ModelRouter["Service"] =>
  routerOf(
    callsFor(
      {
        agents,
        cardId,
        model: (phase, _, task, agentRef) => (typeof model === "function" ? model(phase, task, agentRef) : model),
        decision: () => decision,
        hat,
      },
      makeBlockedBackoff(),
    ),
  )

/** `effect` on models handed in, at their cadence (ambient when unsaid: a lone call is a one-shot), with the code
 *  sandbox the caller provides, if any (a card's code given as source, Code Mode). */
export const routed = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  models: RouteModels,
  sandbox?: CodeSandbox["Service"],
) => {
  const on = Effect.provideService(effect, ModelRouter, routeModels(models))
  const timed = models.cadence ? Effect.provideService(on, CallCadenceRef, models.cadence) : on
  return sandbox ? Effect.provideService(timed, CodeSandbox, sandbox) : timed
}
