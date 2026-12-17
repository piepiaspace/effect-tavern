// Lookup and dream probe with run_code and submit typed data with commit.
// Record alone can commit a modified state clone inside the sandbox.
import {
  CallCadenceRef,
  modelError,
  stageTool,
  type Message,
  type Model,
  type StageBudget,
} from "@effect-tavern/provider"
import { Effect, type Schema } from "effect"
import type { Decided } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import type { TurnError } from "../session.ts"
import { createOffstageHost, createRunCodeTool, isRunCodeCommit, type OffstageHostOptions } from "./host.ts"
import { decideUsageValue, emptyDecideUsage, type ContextEngineDeps } from "./shared.ts"

export type CommitCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
type OutputSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

type Messages = (model: Model) => Message[]

type SandboxSession<T, S extends OutputSchema> = {
  readonly emit: Emit
  readonly signal: TurnSignal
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
      readonly fallback: () => Effect.Effect<Messages, TurnError>
    }
)

const foreground = { stepTimeoutMs: 60_000, timeoutMs: 90_000, maxTotalOutputTokens: 8_192 }
const budgets: Record<"lookup" | "record" | "direct", StageBudget> = {
  lookup: { ...foreground, maxSteps: 4 },
  record: { ...foreground, maxSteps: 3 },
  direct: { maxSteps: 8, stepTimeoutMs: 120_000, timeoutMs: 300_000, maxTotalOutputTokens: 24_576 },
}

export const sandboxSessionFor =
  ({ calls, evidence, runCodeModeEffect }: ContextEngineDeps) =>
  <T, S extends OutputSchema = OutputSchema>(s: SandboxSession<T, S>): Effect.Effect<T, TurnError> =>
    Effect.gen(function* () {
      if (s.phase !== "record" && (!runCodeModeEffect || s.model.tools === false)) {
        const messages = yield* s.fallback()
        let value: T
        yield* calls.obj(s.emit, s.phase, s.schema, messages, {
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
      const decided = s.decided ?? (yield* Effect.result(calls.resolveDecision(s.phase, s.emit)))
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
        signal: s.signal,
        seed: s.seed,
        decideUsage,
        ...(s.phase === "record" && { validateCommit: (value: unknown) => checked(s.validateCommit(value)) }),
      })
      const commit =
        s.phase !== "record" &&
        stageTool(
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
      const outcome = yield* calls
        .native(
          s.emit,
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
        .pipe(
          // a dream's steps reuse their prefix within minutes and never after: a burst; lookup and record loops keep
          // their turn's cadence, sharing its head
          s.phase === "direct" ? Effect.provideService(CallCadenceRef, "burst") : (loop) => loop,
        )
      if (outcome.status === "completed" && committed) return committed.value
      const why = outcome.status === "budget_exhausted" ? `${outcome.status}: ${outcome.reason}` : outcome.status
      const stage = s.phase === "direct" ? "dream" : s.phase
      return yield* modelError(new Error(`${stage} stage did not commit (${why})`))
    })
