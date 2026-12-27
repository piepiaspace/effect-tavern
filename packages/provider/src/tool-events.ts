// Pure trace and budget data contracts shared across provider single-step wire records, runtime AgentCore, and the
// Inspector UI. Multi-step execution lives exclusively in `@effect-tavern/runtime/src/agent-core/`.
import { modelMessageSchema } from "ai"
import { Schema } from "effect"
import type { Message } from "./call.ts"
import { Usage } from "./fault.ts"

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
  /** UTF-8 size of one tool result kept inline. Defaults to 16 KiB. */
  maxToolResultBytes?: number
  /** Orthogonal 4th clock: active compute ceiling (model + tool execution, strictly excluding human waitMs). */
  maxActiveComputeMs?: number
  /** Optional single-step ceiling (used by targeted tests/overrides). */
  stepTimeoutMs?: number
  /** Alias for `maxActiveComputeMs`. */
  timeoutMs?: number
}

/** The call a runner is about to execute, as hooks see it. */
export interface ToolCallRequest {
  readonly step: number
  readonly toolCallId: string
  readonly name: string
  readonly input: unknown
}

export type BudgetExhaustedReason = "steps" | "output_tokens" | "step_input_tokens" | "total_input_tokens" | "timeout"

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
 *  it (`denied`), or it never finished (`aborted`). */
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
export type LoopTrace = readonly LoopStep[]

/** One model request as the Inspector's call table keeps it. */
export interface StepCall {
  readonly messages: readonly Message[]
  readonly response: readonly Message[]
  readonly usage: Usage
  readonly finishReason: string
  readonly rawFinishReason?: string
  readonly ms: number
}

export { traceUsage } from "./fault.ts"
