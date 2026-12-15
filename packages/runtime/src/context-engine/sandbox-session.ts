// One run_code stage from host bridge to commit: the single way a stage enters the sandbox.
//
// Scripts only read (`host.*` is a query surface); a stage's writes are its typed commit, checked by `validateCommit`
// and applied by the caller. What a stage may commit is therefore `T`, never a capability of the host.
import type { Message, Model, StageOutcome } from "@effect-tavern/provider"
import { Effect } from "effect"
import type { callsFor, Decided } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { StoryContextPort } from "./evidence.ts"
import { createOffstageHost, createRunCodeTool, isRunCodeCommit, type OffstageHostOptions } from "./host.ts"
import { decideUsageValue, emptyDecideUsage, isRecord } from "./shared.ts"

export type CommitCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

export interface SandboxSession<T> {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly phase: "lookup" | "direct" | "record"
  readonly messages: (model: Model) => Message[]
  readonly model?: Model
  readonly seed: number
  readonly maxSteps: number
  /** What the call reports it did, beside its phase (session.ts `task`). */
  readonly task?: "dream"
  readonly host: Omit<OffstageHostOptions, "evidence" | "decision" | "decideUsage">
  /** The stage's decision model when it is already resolved; `off`: `host.decide` answers null. */
  readonly decided?: Decided | "off"
  /** The commit's own keys: what tells a commit labeled `inspect` from data the script only looked at, so one on the
   *  last step is taken as the commit. Without them only an explicit commit counts. */
  readonly commitKeys?: readonly string[]
  readonly validateCommit: (value: unknown) => CommitCheck<T>
}

export type SandboxResult<T> =
  | { readonly status: "committed"; readonly value: T }
  | { readonly status: "exhausted"; readonly error: string }

/** The value of an `inspect` that used up the last step, when it has the shape of a commit: no step is left to relabel
 *  it. Commit checks are lenient (an empty object commits nothing), so every key must be the commit's own. */
const mislabeledCommit = (r: StageOutcome, keys: readonly string[] | undefined): unknown => {
  if (!keys || r.status !== "budget_exhausted" || r.reason !== "steps") return undefined
  const result = r.trace.at(-1)?.calls.at(-1)?.result
  if (!result?.ok || !isRecord(result.value) || result.value["kind"] !== "inspect") return undefined
  const value = result.value["value"]
  if (!isRecord(value)) return undefined
  const own = Object.keys(value)
  return own.length && own.every((k) => keys.includes(k)) ? value : undefined
}

export const sandboxSessionFor = (deps: {
  readonly calls: ReturnType<typeof callsFor>
  readonly evidence: StoryContextPort
  readonly runCodeModeEffect: RunCodeModeEffect
}) => {
  const { calls, evidence, runCodeModeEffect } = deps
  return <T>(s: SandboxSession<T>) =>
    Effect.gen(function* () {
      const decided = s.decided ?? (yield* Effect.result(calls.resolveDecision(s.phase, s.emit)))
      const decision = decided !== "off" && decided._tag === "Success" ? decided.success : undefined
      const decideUsage = emptyDecideUsage()
      let committed: { readonly value: T } | undefined
      const validateCommit = (value: unknown): CommitCheck<T> => {
        const checked = s.validateCommit(value)
        if (checked.ok) committed = { value: checked.value }
        return checked
      }
      const tool = createRunCodeTool({
        runCodeModeEffect,
        host: createOffstageHost({ ...s.host, evidence, decision, decideUsage }),
        signal: s.signal,
        seed: s.seed,
        maxSteps: s.maxSteps,
        decideUsage,
        validateCommit,
      })
      const outcome = yield* calls.native(
        s.emit,
        s.phase,
        s.messages,
        {
          tools: { run_code: tool },
          completion: { tool: "run_code", when: isRunCodeCommit },
          budget: { maxSteps: s.maxSteps, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
          call: { name: s.phase },
        },
        {
          extraUsage: () => decideUsageValue(decideUsage),
          ...(s.task && { task: s.task }),
          ...(s.model && { resolved: s.model }),
          settle: (r) => {
            const value = mislabeledCommit(r, s.commitKeys)
            const checked = value === undefined ? undefined : validateCommit(value)
            return checked?.ok
              ? {
                  status: "completed",
                  value: { kind: "commit", value: checked.value },
                  trace: r.trace,
                  usage: r.usage,
                  degraded: "inspect_as_commit",
                }
              : r
          },
        },
      )
      if (outcome.status === "completed" && committed)
        return { status: "committed", value: committed.value } satisfies SandboxResult<T>
      const why = outcome.status === "budget_exhausted" ? `${outcome.status}: ${outcome.reason}` : outcome.status
      return { status: "exhausted", error: `stage did not commit (${why})` } satisfies SandboxResult<T>
    })
}
