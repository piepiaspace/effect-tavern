// A tool loop's contract (tool-loop.ts): what a run is given, what it tells as it runs (the events a consumer folds into
// a live view), and what it keeps (the trace, each model request with the calls that answered it, that the Inspector
// reads off a call's record).
import { modelMessageSchema } from "ai"
import { Schema, type Effect } from "effect"
import type { CallOptions, Message } from "./call.ts"
import { Usage } from "./fault.ts"
import type { StepEvent } from "./tool-step.ts"
import type { ToolResult } from "./tool-result.ts"
import type { LoopTool } from "./tools.ts"

export interface ToolLoopBudget {
  /** Model requests the run may make. Absent: the run goes on until the model answers or the player stops it. */
  maxSteps?: number
  /** Consecutive steps allowed to repeat the same ordered calls and inputs before asking for a correction. */
  maxIdenticalToolSteps?: number
  /** Per model request, including the final request. */
  maxOutputTokens?: number
  /** Cumulative visible output across steps. Does not constrain reasoning or set a request limit. */
  maxTotalOutputTokens?: number
  /** Local request estimate, including tool schemas. */
  maxStepInputTokens?: number
  /** Actual input usage so far plus the next request estimate. */
  maxTotalInputTokens?: number
  /** UTF-8 size of one tool result sent to the model. Defaults to 16 KiB. */
  maxToolResultBytes?: number
  /** One model request and all tools in its response. */
  stepTimeoutMs?: number
  /** Whole run, including tool execution. */
  timeoutMs?: number
}
/** The player's Stop as the loop hears it (runtime's `TurnSignal` is one). A stop is an outcome, not an interruption:
 *  the request in flight is aborted and drained, a tool or an approval waiting is cut, and the run ends `stopped` with
 *  what it had. */
export interface StopSignal {
  /** Cumulative time suspended on the player, sampled around each serial tool call. */
  readonly waitMs?: () => number
  readonly stopped: () => boolean
  readonly onStop: Effect.Effect<void>
}
/** The call a loop is about to run, as `rewriteResult` sees it. */
export interface ToolCallRequest {
  readonly step: number
  readonly toolCallId: string
  readonly name: string
  readonly input: unknown
}
export type ToolLoopCompletion =
  | { readonly text: true }
  | {
      readonly tool: string
      readonly when?: (value: unknown) => boolean
      /** A tool that can also stage a final answer, e.g. a sandbox with a commit operation. */
      readonly also?: { readonly tool: string; readonly when: (value: unknown) => boolean }
      /** Decode this field as the terminal tool streams, locking out all companion calls. */
      readonly streamTextField?: string
    }
export type BudgetExhaustedReason = "steps" | "output_tokens" | "step_input_tokens" | "total_input_tokens" | "timeout"
export interface ToolLoopOptions {
  /** The same definitions go out on every step: they open every vendor's cached prefix. Empty: one plain request. */
  tools: Readonly<Record<string, LoopTool>>
  /** Text answers (the default) or a named tool's success ends the run. A completion tool must validate the whole
   *  transaction; a false `when(value)` keeps a successful probe in the conversation. */
  completion?: ToolLoopCompletion
  budget: ToolLoopBudget
  call?: CallOptions
  stop?: StopSignal
  /** What a ran call's result becomes before anything keeps it: the trace, the events, the model's next request, a
   *  replay all see the rewritten form (free chat trims a large result into a blob envelope here). A failure fails the run. */
  rewriteResult?: (result: ToolResult, call: ToolCallRequest) => Effect.Effect<ToolResult, unknown>
}

const TraceMessage = Schema.declare((v): v is Message => modelMessageSchema.safeParse(v).success)
const ToolResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Unknown,
    hint: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.String,
    message: Schema.String,
    hint: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.Unknown),
  }),
])
/** How a call ended: it ran and succeeded, it ran or was refused and answered an error, a person or the policy declined
 *  it (a result coded `denied`: tools.ts `toolCallStatus`), or it never finished (the run stopped, ran out, or closed
 *  before it). The same four as runtime chat.ts. */
export const ToolCallStatus = Schema.Literals(["completed", "failed", "denied", "aborted"])
export type ToolCallStatus = typeof ToolCallStatus.Type
const ToolTrace = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
  result: ToolResultSchema,
  status: ToolCallStatus,
  replayed: Schema.Boolean,
  ms: Schema.Number,
  waitMs: Schema.optionalKey(Schema.Number),
})
export type ToolTrace = typeof ToolTrace.Type
const LoopStep = Schema.Struct({
  index: Schema.mutableKey(Schema.Number),
  messages: Schema.mutableKey(Schema.Array(TraceMessage)),
  response: Schema.mutableKey(Schema.optional(Schema.Array(TraceMessage))),
  finishReason: Schema.mutableKey(Schema.optional(Schema.String)),
  usage: Schema.mutableKey(Schema.optional(Usage)),
  calls: Schema.mutableKey(Schema.mutable(Schema.Array(ToolTrace))),
  ms: Schema.mutableKey(Schema.optional(Schema.Number)),
})
export type LoopStep = typeof LoopStep.Type
const LoopTrace = Schema.Array(LoopStep)
export type LoopTrace = typeof LoopTrace.Type

/** One model request as the Inspector's call table keeps it: what went out (as compiled, cache marks included), what
 *  came back, its usage, its time and why it ended (`stopped` when the run's stop cut it). */
export interface StepCall {
  readonly messages: readonly Message[]
  readonly response: readonly Message[]
  readonly usage: Usage
  readonly finishReason: string
  readonly rawFinishReason?: string
  readonly ms: number
}
export type ToolLoopOutcome = {
  trace: LoopTrace
  usage: Usage
} & (
  | { status: "completed"; value: unknown }
  | { status: "budget_exhausted"; reason: BudgetExhaustedReason }
  | { status: "stopped" }
)
/** What a run tells, in order. Per step: `step-start`, its parts as they stream (tool-step.ts `StepEvent`), `step-end`
 *  with the request's record; then per call, `tool-start` when it runs (a person asked about it is the tool's own
 *  business, under it), `tool-end` with its trace. Every call a `tool-input` opened is closed by exactly one `tool-end`, an
 *  unrun one as `aborted`, before `done`; a failed run ends the stream with its error instead. Events are shared, not
 *  copied: read them, never change them. */
export type ToolLoopEvent =
  | { readonly kind: "step-start"; readonly step: number; readonly messages: readonly Message[] }
  | StepEvent
  | { readonly kind: "deliver-text"; readonly step: number; readonly text: string }
  | { readonly kind: "step-end"; readonly step: number; readonly call: StepCall }
  | { readonly kind: "tool-start"; readonly step: number; readonly toolCallId: string }
  | { readonly kind: "tool-end"; readonly step: number; readonly trace: ToolTrace }
  | { readonly kind: "done"; readonly outcome: ToolLoopOutcome }

export class ToolLoopError extends Schema.TaggedError<ToolLoopError>()("tavern/ToolLoopError", {
  message: Schema.String,
  trace: LoopTrace,
  usage: Usage,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
}) {}

/** Folds an event into a trace as the run keeps it: what an interrupted run's consumer reports. */
export const traceEvent = (trace: LoopStep[], event: ToolLoopEvent): void => {
  if (event.kind === "step-start") trace.push({ index: event.step, messages: [...event.messages], calls: [] })
  const step = "step" in event ? trace.find((s) => s.index === event.step) : undefined
  if (!step) return
  if (event.kind === "step-end") {
    step.response = [...event.call.response]
    step.usage = event.call.usage
    step.finishReason = event.call.finishReason
    step.ms = event.call.ms
  }
  // A stage can be interrupted before the loop emits tool-end. Keep open calls in the
  // cancellation trace until their actual result replaces them.
  if (event.kind === "tool-input" || event.kind === "tool-call" || event.kind === "tool-end") {
    const call: ToolTrace =
      event.kind === "tool-end"
        ? event.trace
        : {
            name: event.name,
            toolCallId: event.toolCallId,
            input: event.kind === "tool-call" ? event.input : null,
            result: { ok: false, code: "aborted", message: "Stage interrupted." },
            status: "aborted",
            replayed: false,
            ms: 0,
          }
    const index = step.calls.findIndex((c) => c.toolCallId === call.toolCallId)
    if (index < 0) step.calls.push(call)
    else step.calls[index] = call
  }
}

export { traceUsage } from "./fault.ts"
