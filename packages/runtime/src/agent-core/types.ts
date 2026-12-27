import type { ZoneBounds } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Message, Model } from "@effect-tavern/provider/src/call.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import type { ToolCallRequest, ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import type { StepEvent, StepToolCall, Streamed } from "@effect-tavern/provider/src/tool-step.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import type { ToolContext, ToolProgressUpdate } from "@effect-tavern/provider/src/tools.ts"
import type { Effect } from "effect"
import { Schema } from "effect"

export class AgentProtocolError extends Schema.TaggedError<AgentProtocolError>()("tavern/AgentProtocolError", {
  message: Schema.String,
}) {}

/** The keys that affect a multi-step provider prefix are frozen for one invocation. */
export interface InvocationSnapshot {
  readonly task: string
  readonly model: Model
  readonly messages: readonly Message[]
  readonly tools: Readonly<Record<string, AgentTool>>
  readonly call: CallOptions
  readonly cacheKey: {
    readonly toolChoice: "auto"
    readonly maxOutputTokens?: number
    readonly effort?: string
  }
  readonly completion: CompletionContract
  readonly budget: ToolLoopBudget
}

export interface AgentTool {
  readonly description: string
  readonly inputSchema: unknown
  readonly timeoutMs?: number
  readonly probe?: boolean
  /** Hard execution ceiling, independent of model and human-wait time. */
  readonly execMs?: number
  /** Reset by each progress update. */
  readonly idleMs?: number
  readonly execute: (
    input: unknown,
    context: ToolContext & {
      readonly onUpdate: (progress: ToolProgress) => void
      readonly finalizeReserve: boolean
      readonly resolution?: AgentResolution
    },
  ) => Promise<ToolResult> | Effect.Effect<ToolResult, unknown>
  /** A planned human wait. The runner persists its question before it emits `suspended`. */
  readonly executeAgent?: (
    input: unknown,
    context: ToolContext & {
      readonly onUpdate: (progress: ToolProgress) => void
      readonly finalizeReserve: boolean
      readonly resolution?: AgentResolution
    },
  ) => Promise<AgentToolExecution> | Effect.Effect<AgentToolExecution, unknown>
}

export type AgentToolExecution =
  | { readonly kind: "result"; readonly result: ToolResult; readonly accepted?: readonly (() => void)[] }
  | { readonly kind: "suspend"; readonly question: unknown }
  | { readonly kind: "stopped" }

export type AgentToolSlot = {
  readonly toolCallId: string
  readonly name: string
  readonly input: unknown
  readonly argsFingerprint: string
  readonly invalid?: boolean
  readonly error?: string
} & (
  | { readonly state: "completed"; readonly result: ToolResult }
  | { readonly state: "awaiting_input"; readonly question: unknown }
  | { readonly state: "queued" }
)

/** JSON-only run facts. Live Effects, Fibers and Deferred values never enter a checkpoint. */
export interface AgentCheckpoint {
  readonly runId: string
  readonly generation: number
  readonly step: number
  readonly reserve: boolean
  readonly messagesBeforeSealedResponse: readonly Message[]
  readonly sealedAssistantResponse: readonly Message[]
  readonly slots: readonly AgentToolSlot[]
  readonly queuedSteering: readonly Message[]
  readonly queuedFollowUp: readonly Message[]
  /** Original static/prefix/sentEnd zone indices so cold resume preserves prefix cache hits. */
  readonly zoneBounds?: ZoneBounds
}

export type AgentResolution =
  | { readonly toolCallId: string; readonly approve: true; readonly answer?: unknown; readonly waitMs?: number }
  | {
      readonly toolCallId: string
      readonly approve: false
      readonly feedback?: string
      readonly code?: string
      readonly stop?: boolean
      readonly waitMs?: number
    }

export interface AgentCheckpointStore {
  /** Cut ①. Atomically create the pending turn and initial run metadata. */
  begin(checkpoint: AgentCheckpoint): Effect.Effect<void, unknown>
  /** Cut ②. Persist after the batch settles, before another model request. */
  stepBoundary(checkpoint: AgentCheckpoint): Effect.Effect<void, unknown>
  /** Cut ③. Commit suspended turn plus checkpoint before the UI is told to publish a question. */
  suspend(checkpoint: AgentCheckpoint): Effect.Effect<void, unknown>
  /** Cut ④. Settle the terminal turn and remove its checkpoint atomically. */
  settle(checkpoint: AgentCheckpoint, outcome: AgentOutcome): Effect.Effect<void, unknown>
}

export type ToolProgress = ToolProgressUpdate

export type CompletionContract =
  | { readonly kind: "text" }
  | {
      readonly kind: "tool"
      readonly tool: string
      readonly also?: { readonly tool: string; readonly when?: (value: unknown) => boolean }
      /** Number of ordinary exploration requests before the one reserve request. */
      readonly explorationSteps: number
      readonly isComplete?: (result: ToolResult) => result is Extract<ToolResult, { ok: true }>
      /** Decode this field as the terminal tool streams, locking out all companion calls. */
      readonly streamTextField?: string
    }

export interface AgentStepRequest {
  readonly snapshot: InvocationSnapshot
  readonly messages: readonly Message[]
  readonly step: number
  readonly emit: (event: StepEvent) => void
  readonly timeout?: { readonly firstChunkMs?: number; readonly chunkIdleMs?: number }
  readonly sessionId?: string
}

export type AgentStep = (request: AgentStepRequest, signal: AbortSignal) => Effect.Effect<Streamed, unknown>

export interface BlobCasPort {
  put(text: string): Effect.Effect<string, unknown>
  read(hash: string): Effect.Effect<string | undefined, unknown>
}

export type AgentEvent =
  | { readonly kind: "step-start"; readonly step: number; readonly messages: readonly Message[] }
  | StepEvent
  | { readonly kind: "deliver-text"; readonly step: number; readonly text: string }
  | { readonly kind: "step-end"; readonly step: number; readonly result: Streamed }
  | { readonly kind: "mailbox-admitted"; readonly step: number; readonly messages: readonly Message[] }
  | { readonly kind: "suspended"; readonly checkpoint: AgentCheckpoint }
  | { readonly kind: "tool-start"; readonly step: number; readonly toolCallId: string; readonly name: string }
  | {
      readonly kind: "tool-update"
      readonly step: number
      readonly toolCallId: string
      readonly progress: ToolProgress
    }
  | {
      readonly kind: "tool-end"
      readonly step: number
      readonly toolCallId: string
      readonly name: string
      readonly result: ToolResult
      readonly replayed?: boolean
      readonly ms?: number
      readonly waitMs?: number
    }

export type AgentOutcome<Out = unknown> = {
  readonly messages: readonly Message[]
  readonly steps: number
  readonly usage: Usage
} & (
  | { readonly status: "completed"; readonly value: Out }
  | { readonly status: "did_not_commit" }
  | { readonly status: "stopped" }
  | { readonly status: "suspended"; readonly checkpoint: AgentCheckpoint }
  | { readonly status: "budget_exhausted"; readonly reason: string }
)

export interface AgentRunnerOptions {
  readonly snapshot: InvocationSnapshot
  readonly sessionId?: string
  readonly step: AgentStep
  readonly cas?: BlobCasPort
  readonly onEvent?: (event: AgentEvent) => void
  readonly llmFirstChunkMs?: number
  readonly llmChunkIdleMs?: number
  /** Active compute ceiling (model + tool execution, strictly excluding human waitMs). */
  readonly maxActiveComputeMs?: number
  /** Default per-tool hard execution ceiling when a tool does not declare its own `execMs` / `timeoutMs`. */
  readonly defaultToolExecMs?: number
  /** Cumulative human wait clock for inline tools (subtracted from active compute and per-call ms). */
  readonly waitMs?: () => number
  readonly signal?: AbortSignal
  readonly mailbox?: AgentMailbox
  readonly runId?: string
  readonly checkpointStore?: AgentCheckpointStore
  readonly resume?: { readonly checkpoint: AgentCheckpoint; readonly resolution: AgentResolution }
  /** Revalidate latest permission scope before an approved suspended call runs. */
  readonly revalidate?: (slot: AgentToolSlot) => Effect.Effect<boolean | "unavailable", unknown>
}

export interface AgentMailbox {
  steer(message: Message): void
  followUp(message: Message): void
  takeBoundary(hadToolCalls: boolean): readonly Message[]
  pendingSnapshot?(): { readonly steering: readonly Message[]; readonly followUp: readonly Message[] }
  restorePending?(pending: { readonly steering: readonly Message[]; readonly followUp: readonly Message[] }): void
}

export interface ToolCall extends ToolCallRequest {
  readonly name: string
}

export type ToolCallLike = StepToolCall
