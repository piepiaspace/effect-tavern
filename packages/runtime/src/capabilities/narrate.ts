// Narrate: the scene's prose, streamed from the narrate model over the narrate document, which its provider compiles
// and reports as sent. How it is written, stopped, gone on with or cut off is every role's prose's (prose.ts).
import { Fault } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema } from "effect"
import type { WindowView } from "../budget.ts"
import { defineOp } from "../catalog/op.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import { contextLookup, resourcesAt } from "../context.ts"
import { disclosuresOf } from "../lore-delivery.ts"
import { nameOf } from "../pipeline/calls.ts"
import { toRejected, type Rejected } from "../rejected.ts"
import type { DraftTarget } from "../session.ts"
import { stageTools } from "../stage-tools/index.ts"
import { openWork } from "../story-agents.ts"
import { ModelRouter, TraceSinkRef, type ModelFailure } from "./env.ts"
import { narratePromptOf, NarratePromptRequest, type NarratePrompt } from "./narrate-request.ts"
import { observationFields, observeInput } from "./observation.ts"
import { assembleNarrate } from "./prompt.ts"
import { deliverProse, writeProse, type Written } from "./prose.ts"
import { Disclosures } from "./transcript.ts"

/** What narrate writes from: the narrate document's materials, as an outside caller hands them in (a card and the
 *  player's rows) or as a story assembled them. The model's hat and wire say are its own. */
export const NarrateInput = NarratePromptRequest.mapFields(({ hat: _hat, wire: _wire, roles: _roles, ...rest }) => ({
  ...rest,
  ...observationFields,
  /** Layers already disclosed this turn, as returned by lookup. */
  disclosures: Schema.optionalKey(Disclosures),
}))
export type NarrateInput = (typeof NarrateInput.Type | NarratePrompt) & {
  /** Where the prose streams before a story lands it, on the stage event. */
  readonly view?: StageView
  readonly draft?: DraftTarget
  /** A story's request: the window its `history` was cut to (derived.ts `window`), which its call carries; none, an
   *  outside caller's history goes as given. */
  readonly window?: WindowView
}

/** What a narration gave (prose.ts `Written`). */
export const NarrateOutput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prose"),
    parts: Schema.Array(Schema.Json),
    proseStatus: Schema.Literals(["generated", "stopped", "truncated"]),
    fault: Schema.optionalKey(Fault),
  }),
  Schema.Struct({ kind: Schema.Literal("none") }),
])
export type NarrateOutput = Written

export const NARRATE_BUDGET = {
  maxSteps: 8,
  maxStepInputTokens: 262_144,
  maxTotalInputTokens: 2_097_152,
}

export const executeNarrate = (
  input: NarrateInput,
): Effect.Effect<NarrateOutput, ModelFailure | Rejected, ModelRouter> =>
  Effect.gen(function* () {
    const prompt = yield* Effect.try({ try: () => narratePromptOf(input), catch: toRejected })
    const target = input.draft
    const router = yield* ModelRouter
    const { emit } = yield* TraceSinkRef
    yield* emit({ kind: "stage", phase: "narrate", ...(target && { draft: target }) })
    const {
      invocation,
      resolved: M,
      about,
    } = yield* openWork(router, "narrate", {
      slot: "narrate",
      execution: input.execution,
    })
    const document = assembleNarrate(
      {
        ...prompt,
        wire: { format: M.format, model: nameOf(M.model), prefill: M.prefill, reasoningBack: M.reasoningBack },
      },
      invocation,
    )
    const writing = { slot: "narrate" as const, invocation, resolved: M, about, document, window: input.window }
    if (invocation.execution === "direct") return yield* writeProse(writing)
    const history = "resolvedTrace" in input ? undefined : input
    const view =
      input.view ??
      observeInput(history ?? {}, {
        compiled: prompt.compiledState,
        state: prompt.state.state as Schema.Json,
        ...(prompt.lore && {
          lookup: contextLookup(
            resourcesAt({
              lore: prompt.lore,
              state: prompt.state,
              seen: [
                ...(history?.turns?.flatMap((t) => t.disclosures ?? []) ?? []),
                ...(history?.disclosures ?? disclosuresOf(prompt.lore, prompt.told)),
              ],
              packs: prompt.resolvedTrace.resolved.entries,
            }),
            prompt.told,
          ),
        }),
      })
    return yield* deliverProse(writing, {
      tools: stageTools("narrate", view, invocation.capabilities),
      defaults: NARRATE_BUDGET,
    })
  })

export const narrateOp = /* @__PURE__ */ defineOp({
  name: "narrate",
  title: "Narrate a scene",
  description: "Generate and stream scene prose from the supplied turn context.",
  input: NarrateInput,
  output: NarrateOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeNarrate,
  streams: true,
})
