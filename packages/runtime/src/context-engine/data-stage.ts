import type { CapabilityPack, EvidenceLedger, ReadonlyEvidence } from "../agents/index.ts"
import { openWork } from "../story-agents.ts"
import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import type { PromptDocument, DocumentProjection } from "../capabilities/prompt.ts"
import { Effect, Schema } from "effect"
import { ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { Decided } from "../pipeline/calls.ts"
import type { ExecutionMode } from "../plan.ts"
import type { Rejected } from "../rejected.ts"
import { runCommittedAgentStage, type CommitCheck } from "../stage-execution.ts"
import { stageTools } from "../stage-tools/index.ts"
import { createOffstageHost, createRunCodeTool, isRunCodeCommit } from "./host.ts"
import { decideUsageValue, emptyDecideUsage, type ContextEngineDeps } from "./shared.ts"
import { stageView, type StageViewOptions } from "./stage-view.ts"

type Messages = (model: Model, invocation: DocumentProjection) => PromptDocument

// Only commit carries the full state schema on the wire. The probe decodes against that same schema locally.
const Draft = Schema.Struct({
  state: Schema.optionalKey(Schema.Unknown),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** The data stages share one settlement rule. A sandbox adds a probe to an agent, never changes the execution mode. */
export const dataStageFor =
  ({ evidence, runCodeModeEffect }: Pick<ContextEngineDeps, "evidence" | "runCodeModeEffect">) =>
  <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>, T>(s: {
    readonly phase: "lookup" | "direct" | "record"
    readonly execution?: ExecutionMode
    readonly seed: number
    readonly host: StageViewOptions
    readonly ledger?: EvidenceLedger
    readonly decided?: Decided | "off"
    readonly schema: S
    /** The answer a loop is asked for, where what it can read lets it say more than one request could. */
    readonly loopSchema?: (capabilities: ReadonlySet<CapabilityPack>) => S
    readonly validateCommit: (input: S["Type"], evidence: ReadonlyEvidence) => CommitCheck<T>
    readonly validateClone?: (input: unknown) => CommitCheck<T>
    readonly messages: (capabilities: ReadonlySet<CapabilityPack>) => Messages
    readonly direct: () => Effect.Effect<Messages, ModelFailure | Rejected, ModelRouter>
    readonly defaults?: ToolLoopBudget
  }): Effect.Effect<T, ModelFailure | Rejected, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      let schema = s.schema
      const work = s.phase === "direct" ? "dream" : s.phase
      const task = s.phase === "direct" ? { task: "dream" as const } : {}
      const { invocation, about: ran } = yield* openWork(router, work, {
        slot: s.phase,
        about: task,
        execution: s.execution,
        sandbox: !!runCodeModeEffect,
        evidence: s.ledger,
        codec: {
          get schema() {
            const { schema: json, definitions } = Schema.toJsonSchemaDocument(schema)
            return { ...json, ...(Object.keys(definitions).length && { $defs: definitions }) } as Record<
              string,
              Schema.Json
            >
          },
          check: s.validateCommit,
        },
      })
      const validate = (input: S["Type"]) => invocation.answer!.check(input)
      const { capabilities } = invocation
      const about = { ...ran, ...task }
      if (invocation.execution === "direct") {
        const messages = yield* s.direct()
        let value: T
        yield* invocation.run(
          router.object(s.phase, s.schema, (model) => messages(model, invocation), {
            ...about,
            validate: (input) => {
              const result = validate(input)
              if (!result.ok) throw new Error(result.message)
              value = result.value
            },
          }),
        )
        return value!
      }
      schema = s.loopSchema?.(capabilities) ?? schema
      const view = stageView({ ...s.host, evidence })
      const tools: Record<string, LoopTool> = stageTools(work, view, capabilities, invocation.evidence)
      if (s.phase === "record" && capabilities.has("validate"))
        tools.state_validate = {
          ...loopTool(
            Draft,
            "Validate a sparse state draft without applying it.",
            async (input) => {
              const decoded = await Schema.decodeUnknownPromise(schema, { onExcessProperty: "error" })(input).then(
                (value) => ({ ok: true as const, value }),
                (error: unknown) => ({ ok: false as const, message: String(error) }),
              )
              const check = decoded.ok ? validate(decoded.value) : decoded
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
      // a script commits by returning the state it cloned, so only where it is given one
      const clone = capabilities.has("state") ? s.validateClone : undefined
      if (runCodeModeEffect && capabilities.has("sandbox")) {
        const decided = capabilities.has("decide")
          ? (s.decided ?? (yield* Effect.result(router.decision(s.phase))))
          : "off"
        const decision = decided !== "off" && decided._tag === "Success" ? decided.success : undefined
        tools.code_run = createRunCodeTool({
          runCodeModeEffect,
          host: () => createOffstageHost({ view, capabilities, decision, decideUsage }),
          signal: yield* TurnSignalRef,
          seed: s.seed,
          decideUsage,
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
        invocation,
        ...(s.defaults && { defaults: s.defaults }),
        messages: s.messages(capabilities),
        tools,
        commitSchema: schema,
        validateCommit: validate,
        externalCommitted: () => committed,
        ...(tools.code_run && clone && { also: { tool: "code_run", when: isRunCodeCommit } }),
        about: { ...about, extraUsage: () => decideUsageValue(decideUsage) },
      })
    })
