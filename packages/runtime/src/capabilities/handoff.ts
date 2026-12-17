// compactHandoff: a prose handoff of a window of turns about to leave the narrator's view, so the story reads on across
// the cut. It folds in the window's earlier handoff when there is one.
import { modelError } from "@effect-tavern/provider"
import { Context, Effect, Schema } from "effect"
import { HandoffOutput, handoffReference, hasTurnText, newestTurns } from "../context-engine/dream.ts"
import { HANDOFF } from "../context-engine/prompts.ts"
import { asCapabilityError, CapabilityError, ModelRouter, type ModelFailure } from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { routed, type RouteModels } from "./router.ts"
import { branchOf, TranscriptTurn } from "./transcript.ts"

export const HandoffInput = Schema.Struct({
  /** The window's turns, oldest first; the newest within the request's ceiling are read. */
  turns: Schema.Array(TranscriptTurn),
  /** The handoff that already covers what came before the window. */
  priorHandoff: Schema.optionalKey(Schema.String),
  standingContext: Schema.optionalKey(OffstageContext),
})
export type HandoffInput = typeof HandoffInput.Type
export { HandoffOutput }
export type HandoffOutput = typeof HandoffOutput.Type

export const compactHandoff = (input: HandoffInput): Effect.Effect<HandoffOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const turns = branchOf(input.turns).filter(hasTurnText)
    if (!turns.length) return yield* modelError(new Error("no turn to hand off"))
    const out = yield* router.object(
      "direct",
      HandoffOutput,
      offstageFor(
        input.standingContext ?? {},
        router.hat,
      )({
        stage: "direct",
        sleep: "handoff",
        reference: handoffReference(newestTurns(turns), input.priorHandoff),
        task: HANDOFF,
      }),
      // one request: no prefix cache written
      { task: "handoff", cache: "off" },
    )
    const handoff = out.handoff.trim()
    if (!handoff) return yield* modelError(new Error("the handoff came back empty"))
    return { handoff }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class HandoffCapability extends Context.Service<
  HandoffCapability,
  { readonly execute: (input: HandoffInput) => Effect.Effect<HandoffOutput, CapabilityError, ModelRouter> }
>()("tavern/HandoffCapability") {
  static readonly live: HandoffCapability["Service"] = {
    execute: (input) => compactHandoff(input).pipe(Effect.mapError(asCapabilityError("handoff"))),
  }
}

export const handoff = (input: HandoffInput, models: RouteModels): Promise<HandoffOutput> =>
  Effect.runPromise(routed(HandoffCapability.live.execute(input), models))
