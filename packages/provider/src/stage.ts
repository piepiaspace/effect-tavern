// Native tool messages, bounded by one execution attempt. Tools operate on caller-owned staging;
// completion validates that staging, but never commits it. Persistence belongs to the runtime.
import { modelMessageSchema, generateText, type ToolSet } from "ai"
import { Effect, Option, Schema } from "effect"
import { cacheFor, zoned, zoneOf } from "./cache.ts"
import {
  effectiveOptions,
  observedError,
  replyText,
  settings,
  usage,
  wireForModel,
  type CallOptions,
  type Message,
  type Model,
} from "./call.ts"
import { Usage } from "./fault.ts"

export interface StageBudget {
  maxSteps: number
  /** Per model request, including the final request. */
  maxOutputTokens?: number
  /** Cumulative visible output across steps. Does not constrain reasoning or set a request limit. */
  maxTotalOutputTokens?: number
  /** One model request and all tools in its response. */
  stepTimeoutMs?: number
  /** Whole attempt, including tool execution. */
  timeoutMs?: number
}
export * from "./stage-tool.ts"
import type { StageTool, ToolResult } from "./stage-tool.ts"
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
const ToolTrace = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
  input: Schema.Unknown,
  result: ToolResultSchema,
  replayed: Schema.Boolean,
  ms: Schema.Number,
})
export type ToolTrace = typeof ToolTrace.Type
const StageStep = Schema.Struct({
  index: Schema.mutableKey(Schema.Number),
  messages: Schema.mutableKey(Schema.Array(TraceMessage)),
  response: Schema.mutableKey(Schema.optional(Schema.Array(TraceMessage))),
  finishReason: Schema.mutableKey(Schema.optional(Schema.String)),
  usage: Schema.mutableKey(Schema.optional(Usage)),
  calls: Schema.mutableKey(Schema.mutable(Schema.Array(ToolTrace))),
  ms: Schema.mutableKey(Schema.optional(Schema.Number)),
})
export type StageStep = typeof StageStep.Type
const StageTrace = Schema.Array(StageStep)
export type StageTrace = typeof StageTrace.Type
export type StageEvent =
  | { kind: "request"; step: number; messages: readonly Message[] }
  | { kind: "response"; step: number; messages: readonly Message[]; usage: Usage; finishReason: string }
  | { kind: "tool"; step: number; call: ToolTrace }
  | { kind: "end"; status: "completed" | "budget_exhausted" | "failed" | "cancelled"; usage: Usage }
export type StageOutcome = {
  trace: StageTrace
  usage: Usage
} & (
  | { status: "completed"; value: unknown }
  | { status: "budget_exhausted"; reason: "steps" | "output_tokens" | "timeout" }
)
export class StageError extends Schema.TaggedError<StageError>()("tavern/StageError", {
  message: Schema.String,
  trace: StageTrace,
  usage: Usage,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
}) {}
export interface StageOptions {
  tools: Readonly<Record<string, StageTool>>
  /** Text completion is suitable for read-only lookup. A named completion tool must validate
   *  the whole transaction, including unresolved domain errors. A false when(value) keeps a successful probe in the conversation. */
  completion: { tool: string; when?: (value: unknown) => boolean } | { text: true }
  budget: StageBudget
  call?: CallOptions
  /** Incremental trace remains observable even when the Effect is interrupted. Must not throw. */
  onEvent?: (event: StageEvent) => void
}
const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })
// Canonical keys make retries insensitive to JSON object member order.
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
const copy = <T>(value: T): T => structuredClone(value)

/** One SDK generation per iteration, with native assistant/tool response messages preserved intact.
 *  Deliberately execute outside SDK execute callbacks: fatal failures must abort, recoverable failures
 *  must return tool results, and a completion tool must be last before it can validate staging.
 *  Tools must honor signal and only mutate attempt-local staging. A new run gets a fresh result cache. */
export const runStageTools = (model: Model, initial: readonly Message[], options: StageOptions) =>
  Effect.suspend(() => {
    const trace: StageStep[] = []
    const total = zero()
    const emit = (event: StageEvent) => options.onEvent?.(copy(event))
    const exhausted = (reason: "steps" | "output_tokens" | "timeout"): StageOutcome => {
      return { status: "budget_exhausted", reason, trace, usage: total }
    }
    const completed = (value: unknown): StageOutcome => {
      return { status: "completed", value, trace, usage: total }
    }
    const { budget, completion } = options
    const fail = (cause: unknown) => {
      const failure = model.exchange ? observedError(cause, model.exchange) : cause
      return new StageError({
        message: failure instanceof Error ? failure.message : String(failure),
        trace,
        usage: total,
        cause: failure,
      })
    }
    const timed = <T>(effect: Effect.Effect<T, StageError>, ms?: number) =>
      ms !== undefined && Number.isSafeInteger(ms) && ms > 0
        ? effect.pipe(Effect.timeoutOption(ms), Effect.map(Option.getOrElse(() => exhausted("timeout"))))
        : effect
    const attempt = Effect.gen(function* () {
      const { eff, tools } = yield* Effect.try({
        try: () => {
          const eff = effectiveOptions(model, options.call ?? {})
          if (model.tools === false) throw new Error("this connection does not support native tool calling")
          for (const [key, value] of Object.entries(budget))
            if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
              throw new Error(`${key} must be a positive safe integer`)
          if (!Number.isSafeInteger(budget.maxSteps) || budget.maxSteps <= 0) throw new Error("maxSteps is required")
          if ("tool" in completion && !Object.hasOwn(options.tools, completion.tool))
            throw new Error(`completion tool ${completion.tool} is not declared`)
          const tools: ToolSet = Object.fromEntries(
            Object.entries(options.tools).map(([name, t]) => [
              name,
              {
                description: t.description,
                inputSchema: t.inputSchema,
              },
            ]),
          )

          return { eff, tools }
        },
        catch: fail,
      })
      // The loop's document: the caller's, then each step's reply and tool results. A step's request marks the end of
      // the one before it (what that step wrote, read back now) and its own end (what the next step reads), so a
      // vendor that caches by breakpoint reads the whole prefix every step; the caller's own marks stand before them.
      // The last step marks only the first: no request follows it, so a write at its end would be paid for, never read.
      const history: Message[] = [...initial]
      const last = budget.maxSteps - 1
      let sentEnd = -1
      const marked = (index: number) =>
        history.map((m, i) =>
          i === sentEnd || (index < last && i === history.length - 1) ? zoned(m, zoneOf(m) ?? "prefix") : m,
        )
      // Every step sends the same tools and the same automatic tool choice. The tool definitions open every vendor's
      // cached prefix (and Anthropic keys the messages' cache on tool_choice too), so a last step that dropped its
      // probes or forced its choice would read nothing back, though it carries the whole grown history. A probe's result
      // needs a later request to read it, and the last step has none: there a probe is refused, not run, and the step's
      // own trailing message, after its last breakpoint, says so.
      const probes = Object.keys(options.tools).filter(
        (name) => options.tools[name].probe && !("tool" in completion && name === completion.tool),
      )
      const closing: Message[] = probes.length
        ? [
            {
              role: "user",
              content: `This is the last step: ${probes.join(", ")} will not run, since nothing reads a result after it. ${
                "tool" in completion ? `Call ${completion.tool} with your final result.` : "Answer in text."
              }`,
            },
          ]
        : []
      const cache = new Map<string, { signature: string; result: ToolResult }>()
      const ceiling = budget.maxTotalOutputTokens ?? Infinity
      let visible = 0
      const runStep = (index: number) =>
        Effect.flatMap(cacheFor(model, [...marked(index), ...(index === last ? closing : [])], options.call), (sent) =>
          Effect.tryPromise({
            try: async (signal): Promise<StageOutcome | undefined> => {
              const messages = wireForModel(model, sent.messages)
              sentEnd = history.length - 1
              const step: StageStep = { index, messages: copy(messages), calls: [] }
              trace.push(step)
              emit({ kind: "request", step: index, messages })
              const started = Date.now()
              const r = await generateText({
                model: model.model,
                ...settings(
                  model.format,
                  eff,
                  typeof model.model === "string" ? model.model : model.model.modelId,
                  sent.off,
                ),
                maxOutputTokens: budget.maxOutputTokens ?? options.call?.maxOutputTokens ?? model.maxOutputTokens,
                maxRetries: 0, // a retry is an explicit new attempt, never hidden from the budget/trace
                messages,
                tools,
                abortSignal: signal,
              })
              signal.throwIfAborted()
              model.exchange?.finish(replyText(r.response.messages))
              const used = usage(r.usage)
              total.input += used.input
              total.output += used.output
              visible += Math.max(0, used.output - (used.reasoning ?? 0))
              total.cacheRead += used.cacheRead
              total.cacheWrite += used.cacheWrite
              if (used.reasoning) total.reasoning = (total.reasoning ?? 0) + used.reasoning
              step.usage = used
              step.response = copy(r.response.messages)
              step.finishReason = r.finishReason
              step.ms = Date.now() - started
              emit({
                kind: "response",
                step: index,
                messages: r.response.messages,
                usage: used,
                finishReason: r.finishReason,
              })
              // SDK already emits results for invalid calls. Replace those with our single result per call;
              // preserve assistant text/reasoning/signatures and tool-call parts without reconstruction.
              history.push(...r.response.messages.filter((m) => m.role !== "tool"))
              if (r.finishReason === "length" || visible > ceiling) return exhausted("output_tokens")
              if (r.finishReason !== "stop" && r.finishReason !== "tool-calls")
                throw new Error(`stage generation ended with ${r.finishReason}`)
              if (!r.toolCalls.length) {
                if ("text" in completion) return completed(r.text)
                history.push({
                  role: "user",
                  content: `The stage is incomplete. Call ${completion.tool} to finish after validating all required work.`,
                })
                return undefined
              }
              let failedThisStep = false
              let refusedProbe = false
              for (const [position, call] of r.toolCalls.entries()) {
                signal.throwIfAborted()
                if (call.providerExecuted)
                  throw new Error("provider-executed tools are not supported in a staged transaction")
                const t0 = Date.now()
                const signature = canonical([call.toolName, call.input])
                const previous = cache.get(call.toolCallId)
                const isFinish = "tool" in completion && completion.tool === call.toolName
                const isTerminalOnly = isFinish && !completion.when
                let result: ToolResult
                let replayed = false
                if (previous && previous.signature !== signature)
                  throw new Error(`toolCallId ${call.toolCallId} was reused with different input`)
                if (isFinish && (failedThisStep || (isTerminalOnly && position !== r.toolCalls.length - 1))) {
                  result = error(
                    "completion_blocked",
                    "Completion must be last, after successful preceding calls. Correct the errors and try again.",
                  )
                } else if (index === last && probes.includes(call.toolName)) {
                  // a probe only reads: refused, it leaves the work whole, so it does not block a completion after it
                  refusedProbe = true
                  result = error(
                    "last_step",
                    `${call.toolName} does not run on the last step: nothing reads its result.`,
                  )
                } else if (previous && Object.hasOwn(tools, call.toolName)) {
                  result = copy(previous.result)
                  replayed = true
                } else if (call.invalid) {
                  result = error(
                    "invalid_tool_call",
                    call.error instanceof Error ? call.error.message : String(call.error),
                  )
                } else if (!Object.hasOwn(tools, call.toolName)) {
                  result = error("unknown_tool", `Unknown tool: ${call.toolName}`)
                } else {
                  // Unexpected exceptions are fatal; only explicit validation results are recoverable.
                  result = await options.tools[call.toolName].execute(call.input, {
                    step: index,
                    maxSteps: budget.maxSteps,
                    toolCallId: call.toolCallId,
                    signal,
                  })
                  signal.throwIfAborted()
                }
                // Require JSON data and detach from mutable staging before caching or retaining a trace.
                result = JSON.parse(JSON.stringify(result)) as ToolResult
                if (!result || typeof result.ok !== "boolean") throw new Error("tool returned an invalid result")
                if (!previous) cache.set(call.toolCallId, { signature, result: copy(result) })
                failedThisStep ||= !result.ok && !refusedProbe
                refusedProbe = false
                const callTrace: ToolTrace = {
                  toolCallId: call.toolCallId,
                  name: call.toolName,
                  input: copy(call.input),
                  result,
                  replayed,
                  ms: Date.now() - t0,
                }
                step.calls.push(callTrace)
                emit({ kind: "tool", step: index, call: callTrace })
                const wireResult = result.ok
                  ? { ok: true, value: result.value }
                  : { ok: false, code: result.code, message: result.message }
                history.push({
                  role: "tool",
                  content: [
                    {
                      type: "tool-result",
                      toolCallId: call.toolCallId,
                      toolName: call.toolName,
                      output: {
                        type: result.ok ? "text" : "error-text",
                        value: JSON.stringify({ ...wireResult, hint: result.hint }),
                      },
                    },
                  ],
                })
                if (isFinish && result.ok && (!completion.when || completion.when(result.value))) {
                  return completed(result.value)
                }
              }
            },
            catch: fail,
          }),
        )
      let outcome: StageOutcome | undefined
      yield* Effect.whileLoop({
        while: () => !outcome && trace.length < budget.maxSteps && visible < ceiling,
        body: () => timed(runStep(trace.length), budget.stepTimeoutMs),
        step: (result) => {
          outcome = result
        },
      })
      return outcome ?? exhausted(trace.length === budget.maxSteps ? "steps" : "output_tokens")
    })
    const bounded = timed(attempt, budget.timeoutMs)
    return bounded.pipe(
      Effect.tap(({ status }) => Effect.sync(() => emit({ kind: "end", status, usage: total }))),
      Effect.tapError(() => Effect.sync(() => emit({ kind: "end", status: "failed", usage: total }))),
      Effect.onInterrupt(() => Effect.sync(() => emit({ kind: "end", status: "cancelled", usage: total }))),
    )
  })
