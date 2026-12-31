// A structured stage settles exactly once through AgentCore (Exploration -> Finalize Reserve). Its terminal tool
// acknowledges the commit, never echoes the payload.
import { boundStepInput } from "./budget.ts"
import { loopBudget, type PreparedInvocation, type Check } from "./agents/index.ts"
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
import type { PromptDocument, DocumentProjection } from "./capabilities/prompt.ts"
import type { LoopHold } from "./pipeline/agent-call.ts"

export type CommitCheck<T> = Check<T>
type OutputSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

type StageInvocation = Pick<PreparedInvocation, "run" | "contract" | "capabilities" | keyof DocumentProjection>

export const STAGE_BUDGET = {
  maxStepInputTokens: 262_144,
  maxTotalInputTokens: 1_048_576,
  maxSteps: 4,
  maxTotalOutputTokens: 8_192,
}

export const runCommittedAgentStage = <S extends OutputSchema, Out>(spec: {
  readonly slot: ModelRouteSlot
  readonly invocation: StageInvocation
  readonly messages: (model: Model, invocation: DocumentProjection) => PromptDocument
  readonly tools: Readonly<Record<string, LoopTool>>
  readonly commitSchema: S
  readonly validateCommit: (decoded: S["Type"]) => CommitCheck<Out>
  readonly externalCommitted?: () => { readonly value: Out } | undefined
  readonly also?: { readonly tool: string; readonly when: (value: unknown) => boolean }
  /** What this stage gives a work that declares no budget, where it is not a foreground stage's. */
  readonly defaults?: ToolLoopBudget
  /** What a caller holds of the loop while it runs. */
  readonly loop?: LoopHold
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
    const { invocation } = spec
    const external =
      spec.slot === "lookup" && invocation.capabilities.has("external")
        ? (yield* ExternalStageToolsRef).lookup
        : undefined
    const budget = boundStepInput(
      loopBudget(invocation.contract, { ...STAGE_BUDGET, ...spec.defaults }),
      spec.about?.resolved,
    )
    const explorationSteps = budget.maxSteps - 1
    const outcome = yield* invocation.run(
      router.native(
        spec.slot,
        (model) => spec.messages(model, invocation),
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
          ...spec.loop,
        },
        spec.about,
      ),
    )
    const final = getCommitted()
    if (outcome.status === "completed" && final) return final.value
    const why = outcome.status === "budget_exhausted" ? `${outcome.status}: ${outcome.reason}` : outcome.status
    // "direct" is the wire's name for any work outside a turn: the task or work itself says which
    const stage = spec.about?.task ?? (spec.slot === "direct" ? (spec.about?.agent?.work ?? "dream") : spec.slot)
    return yield* modelError(new Error(`${stage} stage did not commit (${why})`))
  })
