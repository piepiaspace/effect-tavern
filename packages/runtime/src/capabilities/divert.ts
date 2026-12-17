// Divert: where a storybook goes after a scene. Pure `when` diverts settle with no model (the world engine's
// `story`); a `cue` divert fires only when the decision model reads a clear yes over the established scene. A knot
// whose diverts do not fire stays where it is.
import { Context, Effect, Schema } from "effect"
import type { State as Paths } from "../cond.ts"
import { divertQuestions, divertSelect } from "../decision.ts"
import { Names } from "../names.ts"
import {
  applyDiverts,
  expandStorybookText,
  KnotId,
  planDiverts,
  settlePureDiverts,
  StorybookSpec,
} from "../storybook.ts"
import { asCapabilityError, CapabilityError, ModelRouter, type ModelFailure } from "./env.ts"
import { EstablishedScene, sceneOf } from "./record.ts"
import { routed, type RouteModels } from "./router.ts"

export const DivertInput = Schema.Struct({
  storybook: StorybookSpec,
  /** The knots active before the scene. */
  activeKnots: Schema.Array(KnotId),
  scene: EstablishedScene,
  /** The condition scope after the scene (`state`, `derived`, `meta`, `lore`), and the events it raised. */
  context: Schema.Record(Schema.String, Schema.Json),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The names a cue's text is filled from. */
  names: Schema.optionalKey(Names),
})
export type DivertInput = Omit<typeof DivertInput.Type, "context"> & { readonly context: Paths }

export const DivertOutput = Schema.Struct({
  /** The active knots after the scene. */
  activeKnots: Schema.Array(KnotId),
  /** The cue diverts that fired (`<knot>:<index>`); none leaves the knots to the pure diverts alone. */
  fired: Schema.Array(Schema.String),
})
export type DivertOutput = typeof DivertOutput.Type

export const executeDivert = (input: DivertInput): Effect.Effect<DivertOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const { storybook: book, activeKnots: before, context: scope } = input
    const events = input.events ?? []
    const { pureFired, cueProbes } = planDiverts(book, before, scope, events)
    let fired: readonly string[] = []
    if (cueProbes.length) {
      const router = yield* ModelRouter
      const { prose, input: line } = sceneOf(input.scene)
      const names = input.names ?? {}
      const probes = cueProbes.map((p) => ({
        ...p,
        label: expandStorybookText(p.label, names, scope),
        cue: expandStorybookText(p.cue, names, scope),
      }))
      const q = divertQuestions({ scene: prose, input: line, probes })
      fired =
        (yield* router.decide("record", q.state, q.questions, (answers) => divertSelect(answers, probes), {
          semantic: true,
          onUnsettled: "skip",
          ...(prose && { exposure: "full" as const }),
        })) ?? []
    }
    const activeKnots = settlePureDiverts(
      book,
      applyDiverts(before, pureFired, new Set(fired), cueProbes),
      scope,
      events,
    )
    return { activeKnots: [...activeKnots], fired: [...fired] }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class DivertCapability extends Context.Service<
  DivertCapability,
  { readonly execute: (input: DivertInput) => Effect.Effect<DivertOutput, CapabilityError, ModelRouter> }
>()("tavern/DivertCapability") {
  static readonly live: DivertCapability["Service"] = {
    execute: (input) => executeDivert(input).pipe(Effect.mapError(asCapabilityError("divert"))),
  }
}

export const divert = (input: DivertInput, models: RouteModels): Promise<DivertOutput> =>
  Effect.runPromise(routed(DivertCapability.live.execute(input), models))
