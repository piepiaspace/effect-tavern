import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { PromptDocument } from "../capabilities/prompt.ts"
import { Effect, type Schema } from "effect"
import { ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { Decided } from "../pipeline/calls.ts"
import type { ExecutionMode } from "../plan.ts"
import { runCommittedAgentStage, type CommitCheck } from "../stage-execution.ts"
import { stageTools } from "../stage-tools/index.ts"
import { createOffstageHost, createRunCodeTool, isRunCodeCommit } from "./host.ts"
import { decideUsageValue, emptyDecideUsage, type ContextEngineDeps } from "./shared.ts"
import { stageView, type StageViewOptions } from "./stage-view.ts"

type Messages = (model: Model) => PromptDocument

/** The data stages share one settlement rule. A sandbox adds a probe to an agent, never changes the execution mode. */
export const dataStageFor =
  ({ evidence, runCodeModeEffect }: Pick<ContextEngineDeps, "evidence" | "runCodeModeEffect">) =>
  <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>, T>(s: {
    readonly phase: "lookup" | "direct" | "record"
    readonly execution?: ExecutionMode
    readonly model: Model
    readonly seed: number
    readonly host: StageViewOptions
    readonly readNotes?: Set<string>
    readonly decided?: Decided | "off"
    readonly schema: S
    readonly validateCommit: (input: S["Type"]) => CommitCheck<T>
    readonly validateClone?: (input: unknown) => CommitCheck<T>
    readonly messages: Messages
    readonly direct: () => Effect.Effect<Messages, ModelFailure, ModelRouter>
  }): Effect.Effect<T, ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      const about = { resolved: s.model, ...(s.phase === "direct" && { task: "dream" as const }) }
      if (s.execution !== "agent") {
        const messages = yield* s.direct()
        let value: T
        yield* router.object(s.phase, s.schema, messages, {
          ...about,
          validate: (input) => {
            const result = s.validateCommit(input)
            if (!result.ok) throw new Error(result.message)
            value = result.value
          },
        })
        return value!
      }
      const view = stageView({ ...s.host, evidence })
      const tools: Record<string, LoopTool> = stageTools(s.phase === "direct" ? "dream" : s.phase, view, s.readNotes)
      if (s.phase === "record")
        tools.state_validate = {
          ...loopTool(
            s.schema,
            "Validate a sparse state draft without applying it.",
            async (input) => {
              const check = s.validateCommit(input)
              return check.ok
                ? { ok: true, value: { valid: true } }
                : { ok: false, code: "invalid_commit", message: check.message }
            },
            { parseOptions: { onExcessProperty: "error" } },
          ),
          probe: true,
        }
      const decideUsage = emptyDecideUsage()
      let committed: { readonly value: T } | undefined
      if (runCodeModeEffect) {
        const decided = s.phase === "lookup" ? (s.decided ?? (yield* Effect.result(router.decision(s.phase)))) : "off"
        const decision = decided !== "off" && decided._tag === "Success" ? decided.success : undefined
        const clone = s.validateClone
        tools.code_run = createRunCodeTool({
          runCodeModeEffect,
          host: (readNotes) => createOffstageHost({ view, decision, decideUsage, readNotes }),
          signal: yield* TurnSignalRef,
          seed: s.seed,
          decideUsage,
          readNotes: s.readNotes,
          ...(clone && {
            validateCommit: (value: unknown) => {
              const check = clone(value)
              if (check.ok) committed = { value: check.value }
              return check
            },
          }),
        })
      }
      return yield* runCommittedAgentStage({
        slot: s.phase,
        messages: s.messages,
        tools,
        commitSchema: s.schema,
        validateCommit: s.validateCommit,
        externalCommitted: () => committed,
        ...(runCodeModeEffect && s.validateClone && { also: { tool: "code_run", when: isRunCodeCommit } }),
        about: { ...about, extraUsage: () => decideUsageValue(decideUsage) },
      })
    })
