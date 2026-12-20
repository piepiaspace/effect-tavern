// A tool loop's contract (tool-loop.ts): what a run is given, what it tells as it runs (the events a consumer folds into
// a live view), and what it keeps (the trace, each model request with the calls that answered it, that the Inspector
// reads off a call's record).
import { modelMessageSchema } from "ai"
import { Schema, type Effect } from "effect"
import type { PendingApproval, ToolAuthorization, ToolCallRequest } from "./approval.ts"
import type { CallOptions, Message } from "./call.ts"
import { Usage } from "./fault.ts"
import type { StepEvent } from "./tool-step.ts"
import type { LoopTool, ToolResult } from "./tools.ts"

export interface ToolLoopBudget {
  maxSteps: number
  /** Per model request, including the final request. */
  maxOutputTokens?: number
  /** Cumulative visible output across steps. Does not constrain reasoning or set a request limit. */
  maxTotalOutputTokens?: number
  /** One model request and all tools in its response. */
  stepTimeoutMs?: number
  /** Whole run, including tool execution. */
  timeoutMs?: number
}
/** The player's Stop as the loop hears it (runtime's `TurnSignal` is one). A stop is an outcome, not an interruption:
 *  the request in flight is aborted and drained, a tool or an approval waiting is cut, and the run ends `stopped` with
 *  what it had. */
export interface StopSignal {
  readonly stopped: () => boolean
  readonly onStop: Effect.Effect<void>
}
export interface ToolLoopOptions {
  /** The same definitions go out on every step: they open every vendor's cached prefix. Empty: one plain request. */
  tools: Readonly<Record<string, LoopTool>>
  /** Text answers (the default) or a named tool's success ends the run. A completion tool must validate the whole
   *  transaction; a false `when(value)` keeps a successful probe in the conversation. */
  completion?: { tool: string; when?: (value: unknown) => boolean } | { text: true }
  budget: ToolLoopBudget
  call?: CallOptions
  stop?: StopSignal
  /** Asked before each call runs, every call, so it reads the permission as it stands now (approval.ts). Absent: allow. */
  authorize?: (call: ToolCallRequest) => Effect.Effect<ToolAuthorization>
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
 *  it, or it never finished (the run stopped, ran out, or closed before it). The same four as runtime chat.ts. */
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
  | { status: "budget_exhausted"; reason: "steps" | "output_tokens" | "timeout" }
  | { status: "stopped" }
)
/** What a run tells, in order. Per step: `step-start`, its parts as they stream (tool-step.ts `StepEvent`), `step-end`
 *  with the request's record; then per call, `approval` and `approval-resolved` when a person is asked, `tool-start`
 *  when it runs, `tool-end` with its trace. Every call a `tool-input` opened is closed by exactly one `tool-end`, an
 *  unrun one as `aborted`, before `done`; a failed run ends the stream with its error instead. Events are shared, not
 *  copied: read them, never change them. */
export type ToolLoopEvent =
  | { readonly kind: "step-start"; readonly step: number; readonly messages: readonly Message[] }
  | StepEvent
  | { readonly kind: "step-end"; readonly step: number; readonly call: StepCall }
  | { readonly kind: "approval"; readonly step: number; readonly approval: PendingApproval }
  | {
      readonly kind: "approval-resolved"
      readonly step: number
      readonly approvalId: string
      readonly outcome: "approved" | "denied" | "stopped"
    }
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
  if (event.kind === "tool-end") step.calls.push(event.trace)
}

/** What a trace's requests were billed, summed: the usage of a run that was interrupted before it said. */
export const traceUsage = (trace: readonly LoopStep[]): Usage =>
  trace.reduce<Usage>(
    (u, { usage: s }) => {
      if (!s) return u
      const reasoning = (u.reasoning ?? 0) + (s.reasoning ?? 0)
      return {
        input: u.input + s.input,
        output: u.output + s.output,
        cacheRead: u.cacheRead + s.cacheRead,
        cacheWrite: u.cacheWrite + s.cacheWrite,
        ...(reasoning ? { reasoning } : {}),
      }
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  )
