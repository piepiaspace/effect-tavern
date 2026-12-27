// A structured stage settles exactly once through AgentCore (Exploration -> Finalize Reserve). Its terminal tool
// acknowledges the commit, never echoes the payload.
import { CallCadenceRef, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import { modelError, type Usage } from "@effect-tavern/provider/src/fault.ts"
import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { Effect, type Schema } from "effect"
import {
  ExternalStageToolsRef,
  ModelRouter,
  type ModelFailure,
  type ModelRouteSlot,
  type CallAbout,
} from "./capabilities/env.ts"
import type { PromptDocument } from "./capabilities/prompt.ts"

export type CommitCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
type OutputSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

const foreground = { maxActiveComputeMs: 90_000, maxTotalOutputTokens: 8_192 }
const stageBudget = (slot: ModelRouteSlot): ToolLoopBudget => ({
  maxStepInputTokens: 131_072,
  maxTotalInputTokens: 524_288,
  ...(slot === "direct"
    ? { maxSteps: 8, maxActiveComputeMs: 300_000, maxTotalOutputTokens: 24_576 }
    : { ...foreground, maxSteps: slot === "record" ? 3 : 4 }),
})

// A story's calls share the session head. An isolated invocation or a background dream reads only its own burst.
export const agentCadence = (slot: ModelRouteSlot, around: CallCadence): CallCadence =>
  slot === "direct" || around === "oneshot" ? "burst" : around

export const runCommittedAgentStage = <S extends OutputSchema, Out>(spec: {
  readonly slot: ModelRouteSlot
  readonly stage?: "theater"
  readonly messages: (model: Model) => PromptDocument
  readonly tools: Readonly<Record<string, LoopTool>>
  readonly commitSchema: S
  readonly validateCommit: (decoded: S["Type"]) => CommitCheck<Out>
  readonly externalCommitted?: () => { readonly value: Out } | undefined
  readonly also?: { readonly tool: string; readonly when: (value: unknown) => boolean }
  readonly budget?: ToolLoopBudget
  readonly about?: CallAbout & { readonly resolved?: Model; readonly extraUsage?: () => Usage }
}): Effect.Effect<Out, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    let committed: { readonly value: Out } | undefined
    const getCommitted = () => committed ?? spec.externalCommitted?.()
    const commit = loopTool(
      spec.commitSchema,
      "Submit the validated final output and complete this stage.",
      async (raw) => {
        if (getCommitted()) return { ok: false, code: "already_committed", message: "Stage output already committed." }
        const check = spec.validateCommit(raw)
        if (!check.ok) return { ok: false, code: "invalid_commit", message: check.message }
        committed = { value: check.value }
        return { ok: true, value: { committed: true } }
      },
      { parseOptions: { onExcessProperty: "error" } },
    )
    const stage = spec.stage ?? (spec.slot === "direct" ? "dream" : spec.slot)
    const external = (yield* ExternalStageToolsRef)[stage]
    const around = yield* CallCadenceRef
    const budget = { ...stageBudget(spec.slot), ...spec.budget }
    const explorationSteps = Math.max(0, (budget.maxSteps ?? 4) - 1)
    const outcome = yield* router
      .native(
        spec.slot,
        spec.messages,
        {
          tools: { ...spec.tools, ...external, commit },
          completion: {
            kind: "tool",
            tool: "commit",
            explorationSteps,
            ...(spec.also && { also: spec.also }),
          },
          budget,
          call: { name: spec.slot },
        },
        spec.about,
      )
      .pipe(Effect.provideService(CallCadenceRef, agentCadence(spec.slot, around)))
    const final = getCommitted()
    if (outcome.status === "completed" && final) return final.value
    const why = outcome.status === "budget_exhausted" ? `${outcome.status}: ${outcome.reason}` : outcome.status
    return yield* modelError(new Error(`${spec.slot === "direct" ? "dream" : spec.slot} stage did not commit (${why})`))
  })
