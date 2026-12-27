import { openHandle } from "../agents/index.ts"
import { decisionAgent, roleForWork } from "../story-agents.ts"
// Divert: where a storybook goes after a scene. Pure `when` diverts settle with no model (the world engine's
// `story`); a `cue` divert fires only when the decision model reads a clear yes over the established scene. A knot
// whose diverts do not fire stays where it is.
import { Effect, Schema } from "effect"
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
import { ModelRouter, type ModelFailure } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { EstablishedScene, sceneOf } from "./record.ts"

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
      const invocation = openHandle(roleForWork("cue", router.agents?.())).prepare("cue")
      fired =
        (yield* invocation.run(
          router.decide("record", q.state, q.questions, (answers) => divertSelect(answers, probes), {
            agent: decisionAgent("cue", router.agents?.()),
            onUnsettled: "skip",
            ...(prose && { exposure: "full" as const }),
          }),
        )) ?? []
    }
    const activeKnots = settlePureDiverts(
      book,
      applyDiverts(before, pureFired, new Set(fired), cueProbes),
      scope,
      events,
    )
    return { activeKnots: [...activeKnots], fired: [...fired] }
  })

export const divertOp = /* @__PURE__ */ defineOp({
  name: "divert",
  title: "Divert a storybook",
  description:
    "Resolve pure diverts and evaluate scene cues with the decision model. Returns active knots and fired cue ids.",
  input: DivertInput,
  output: DivertOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeDivert,
})
