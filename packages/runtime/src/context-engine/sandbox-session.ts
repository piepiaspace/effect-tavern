// Lookup and dream probe with run_code and submit typed data with commit.
// Record alone can commit a modified state clone inside the sandbox.
import { CallCadenceRef, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import type { ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { Effect, type Schema } from "effect"
import { ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { Decided } from "../pipeline/calls.ts"
import { createOffstageHost, createRunCodeTool, isRunCodeCommit, type OffstageHostOptions } from "./host.ts"
import { decideUsageValue, emptyDecideUsage, type ContextEngineDeps } from "./shared.ts"

export type CommitCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
type OutputSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

type Messages = (model: Model) => Message[]

type SandboxSession<T, S extends OutputSchema> = {
  readonly messages: Messages
  readonly seed: number
  readonly host: Omit<OffstageHostOptions, "evidence" | "decision" | "decideUsage">
  readonly decided?: Decided | "off"
} & (
  | {
      readonly phase: "record"
      readonly model?: Model
      readonly validateCommit: (value: unknown) => CommitCheck<T>
    }
  | {
      readonly phase: "lookup" | "direct"
      readonly model: Model
      readonly schema: S
      readonly validateCommit: (value: S["Type"]) => CommitCheck<T>
      readonly fallback: () => Effect.Effect<Messages, ModelFailure, ModelRouter>
    }
)

const foreground = { stepTimeoutMs: 60_000, timeoutMs: 90_000, maxTotalOutputTokens: 8_192 }
const budgets: Record<"lookup" | "record" | "direct", ToolLoopBudget> = {
  lookup: { ...foreground, maxSteps: 4 },
  record: { ...foreground, maxSteps: 3 },
  direct: { maxSteps: 8, stepTimeoutMs: 120_000, timeoutMs: 300_000, maxTotalOutputTokens: 24_576 },
}

/** The cadence a tool loop's steps run at. Its steps come seconds apart, each reading the one before, so a loop is never
 *  `oneshot`: a lookup or record called alone, outside any story, runs as a `burst`. Inside a story a lookup or record
 *  keeps the turn's `session`, its head the one the turn's other stages share at the connection's TTL. A dream is a
 *  `burst` wherever it runs: after the turn, its prefix read within its own minutes and never by the next turn, so a
 *  long-lived write of its head would be paid for and not read. */
const loopCadence = (phase: "lookup" | "direct" | "record", around: CallCadence): CallCadence =>
  phase === "direct" || around === "oneshot" ? "burst" : around

export const sandboxSessionFor =
  ({ evidence, runCodeModeEffect }: Pick<ContextEngineDeps, "evidence" | "runCodeModeEffect">) =>
  <T, S extends OutputSchema = OutputSchema>(s: SandboxSession<T, S>): Effect.Effect<T, ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      if (s.phase !== "record" && (!runCodeModeEffect || s.model.tools === false)) {
        const messages = yield* s.fallback()
        let value: T
        yield* router.object(s.phase, s.schema, messages, {
          resolved: s.model,
          ...(s.phase === "direct" && { task: "dream" }),
          validate: (input) => {
            const result = s.validateCommit(input)
            if (!result.ok) throw new Error(result.message)
            value = result.value
          },
        })
        return value!
      }
      if (!runCodeModeEffect) return yield* modelError(new Error("sandbox is unavailable for record code mode"))
      const decided = s.decided ?? (yield* Effect.result(router.decision(s.phase)))
      const decision = decided !== "off" && decided._tag === "Success" ? decided.success : undefined
      const decideUsage = emptyDecideUsage()
      let committed: { readonly value: T } | undefined
      const checked = (check: CommitCheck<T>) => {
        if (check.ok) committed = { value: check.value }
        return check
      }
      const run_code = createRunCodeTool({
        runCodeModeEffect,
        host: createOffstageHost({ ...s.host, evidence, decision, decideUsage }),
        signal: yield* TurnSignalRef,
        seed: s.seed,
        decideUsage,
        ...(s.phase === "record" && { validateCommit: (value: unknown) => checked(s.validateCommit(value)) }),
      })
      const commit =
        s.phase !== "record" &&
        loopTool(
          s.schema,
          "Submit the final result and finish this stage.",
          async (value) => {
            const result = checked(s.validateCommit(value))
            return result.ok
              ? { ok: true, value: { kind: "commit", value: result.value } }
              : { ok: false, code: "invalid_commit", message: result.message }
          },
          { parseOptions: { onExcessProperty: "error" } },
        )
      const around = yield* CallCadenceRef
      const cadence = loopCadence(s.phase, around)
      const outcome = yield* router
        .native(
          s.phase,
          s.messages,
          {
            tools: commit ? { run_code, commit } : { run_code },
            completion: commit ? { tool: "commit" } : { tool: "run_code", when: isRunCodeCommit },
            budget: budgets[s.phase],
            call: { name: s.phase },
          },
          {
            extraUsage: () => decideUsageValue(decideUsage),
            ...(s.phase === "direct" && { task: "dream" }),
            ...(s.model && { resolved: s.model }),
          },
        )
        .pipe(Effect.provideService(CallCadenceRef, cadence))
      if (outcome.status === "completed" && committed) return committed.value
      const why = outcome.status === "budget_exhausted" ? `${outcome.status}: ${outcome.reason}` : outcome.status
      const stage = s.phase === "direct" ? "dream" : s.phase
      return yield* modelError(new Error(`${stage} stage did not commit (${why})`))
    })
