import { Effect } from "effect"
import type { StepToolCall } from "@effect-tavern/provider/src/tool-step.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { argsFingerprint } from "./checkpoint.ts"
import { applyToolResultPolicy } from "./tool-policy.ts"
import type {
  AgentResolution,
  AgentRunnerOptions,
  AgentTool,
  AgentToolExecution,
  AgentToolSlot,
  ToolProgress,
} from "./types.ts"

export interface BatchOptions {
  readonly calls: readonly StepToolCall[]
  readonly tools: Readonly<Record<string, AgentTool>>
  readonly step: number
  readonly reserve: boolean
  readonly completionTool?: string
  readonly alsoCompletionTool?: string
  readonly maxSteps?: number
  readonly rejectCalls?: ToolResult
  readonly isTerminalResult?: (name: string, result: ToolResult) => boolean
  readonly cas?: AgentRunnerOptions["cas"]
  readonly signal?: AbortSignal
  readonly onEvent?: AgentRunnerOptions["onEvent"]
  readonly resumeSlots?: readonly AgentToolSlot[]
  readonly resolution?: AgentResolution
  readonly revalidate?: AgentRunnerOptions["revalidate"]
  readonly rewriteResult?: AgentRunnerOptions["rewriteResult"]
}

export type BatchResult =
  | { readonly status: "completed"; readonly slots: readonly AgentToolSlot[] }
  | { readonly status: "suspended"; readonly slots: readonly AgentToolSlot[] }
  | { readonly status: "stopped"; readonly slots: readonly AgentToolSlot[] }

const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })

/** Run a tool batch in model order, stopping at the first planned human wait. */
export const runToolBatch = (options: BatchOptions): Effect.Effect<BatchResult, unknown> => {
  const slots = options.resumeSlots
    ? [...options.resumeSlots]
    : options.calls.map((call): AgentToolSlot => ({
        toolCallId: call.toolCallId,
        name: call.toolName,
        input: call.input,
        argsFingerprint: argsFingerprint(call.input),
        ...(call.invalid && {
          invalid: true,
          ...(call.error !== undefined && {
            error:
              call.error instanceof Error
                ? call.error.message
                : typeof call.error === "string"
                  ? call.error
                  : (JSON.stringify(call.error) ?? "The tool call arguments are invalid."),
          }),
        }),
        state: "queued",
      }))
  const advance = (index: number): Effect.Effect<BatchResult, unknown, never> =>
    Effect.suspend(() => {
      if (options.signal?.aborted) return Effect.succeed({ status: "stopped", slots })
      if (index >= slots.length) return Effect.succeed({ status: "completed", slots })
      const slot = slots[index]
      if (slot.state === "completed") return advance(index + 1)
      const call = { toolCallId: slot.toolCallId, toolName: slot.name, input: slot.input }
      const tool = options.tools[slot.name]
      const result = (
        value: ToolResult,
        terminal = false,
        waitMs?: number,
        stop = false,
      ): Effect.Effect<BatchResult, unknown, never> => {
        slots[index] = { ...slot, state: "completed", result: value }
        options.onEvent?.({
          kind: "tool-end",
          step: options.step,
          toolCallId: slot.toolCallId,
          name: slot.name,
          result: value,
          ...(waitMs !== undefined && { waitMs }),
        })
        if (terminal || stop) {
          for (let rest = index + 1; rest < slots.length; rest++) {
            const queued = slots[rest]
            if (queued.state === "completed") continue
            const skipped = terminal
              ? error("terminal_reached", "The run already completed in an earlier tool slot.")
              : error("aborted", "The run stopped before this tool call could execute.")
            slots[rest] = { ...queued, state: "completed", result: skipped }
            options.onEvent?.({
              kind: "tool-end",
              step: options.step,
              toolCallId: queued.toolCallId,
              name: queued.name,
              result: skipped,
            })
          }
          return Effect.succeed({ status: terminal ? "completed" : "stopped", slots })
        }
        return advance(index + 1)
      }

      if (slot.state === "awaiting_input") {
        const decision = options.resolution
        if (!decision || decision.toolCallId !== slot.toolCallId) {
          return Effect.succeed({ status: "suspended", slots })
        }
        if (!decision.approve) {
          return result(
            error(decision.code ?? "denied", decision.feedback ?? "The player declined."),
            false,
            decision.waitMs,
            decision.stop,
          )
        }
        const currentPermission = options.revalidate ? options.revalidate(slot) : Effect.succeed(true)
        return currentPermission.pipe(
          Effect.flatMap((allowed) =>
            allowed
              ? (options.onEvent?.({
                  kind: "tool-start",
                  step: options.step,
                  toolCallId: slot.toolCallId,
                  name: slot.name,
                }),
                runCall(tool, call, options).pipe(
                  Effect.flatMap((execution) => settleExecution(execution, decision.waitMs)),
                ))
              : result(error("denied", "Permission changed while this tool was waiting for approval.")),
          ),
        )
      }

      if (slot.invalid) return result(error("invalid_tool_call", slot.error ?? "The tool call arguments are invalid."))
      if (!tool) return result(error("unknown_tool", `Tool ${slot.name} is not in the frozen invocation surface.`))
      if (options.rejectCalls) return result(options.rejectCalls)
      if (options.reserve && slot.name !== options.completionTool && slot.name !== options.alsoCompletionTool) {
        return result(error("finalize_only", "Only the completion tool may run in the Finalize Reserve step."))
      }
      options.onEvent?.({ kind: "tool-start", step: options.step, toolCallId: slot.toolCallId, name: slot.name })
      return runCall(tool, call, options).pipe(Effect.flatMap((execution) => settleExecution(execution)))

      function settleExecution(execution: AgentToolExecution, waitMs?: number): Effect.Effect<BatchResult, unknown> {
        if (execution.kind === "stopped") {
          const stopped = error("aborted", "the run was stopped")
          slots[index] = { ...slot, state: "completed", result: stopped }
          options.onEvent?.({
            kind: "tool-end",
            step: options.step,
            toolCallId: slot.toolCallId,
            name: slot.name,
            result: stopped,
            ...(waitMs !== undefined && { waitMs }),
          })
          return Effect.succeed({ status: "stopped", slots })
        }
        if (execution.kind === "suspend") {
          slots[index] = { ...slot, state: "awaiting_input", question: execution.question }
          for (let rest = index + 1; rest < slots.length; rest++) {
            const queued = slots[rest]
            if (queued.state !== "completed") slots[rest] = { ...queued, state: "queued" }
          }
          return Effect.succeed({ status: "suspended", slots })
        }
        const request = { step: options.step, toolCallId: slot.toolCallId, name: slot.name, input: slot.input }
        const rewritten = options.rewriteResult
          ? options.rewriteResult(execution.result, request)
          : Effect.succeed(execution.result)
        return rewritten.pipe(
          Effect.flatMap((value) =>
            applyToolResultPolicy(value, slot.name, options.cas).pipe(
              Effect.flatMap((policyValue) =>
                Effect.sync(() => {
                  if (policyValue.ok) for (const apply of execution.accepted ?? []) apply()
                }).pipe(
                  Effect.andThen(result(policyValue, options.isTerminalResult?.(slot.name, value) ?? false, waitMs)),
                ),
              ),
            ),
          ),
        )
      }
    })
  return advance(0)
}

const runCall = (
  tool: AgentTool | undefined,
  call: { readonly toolCallId: string; readonly toolName: string; readonly input: unknown },
  options: BatchOptions,
): Effect.Effect<AgentToolExecution, unknown> => {
  if (!tool)
    return Effect.succeed({ kind: "result", result: error("unknown_tool", `Tool ${call.toolName} was removed.`) })
  const accepted: Array<() => void> = []
  const controller = new AbortController()
  const relayAbort = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  else options.signal?.addEventListener("abort", relayAbort, { once: true })
  let active = true
  let resetIdle = () => {}
  let throttleTimer: ReturnType<typeof setTimeout> | undefined
  let buffered: ToolProgress | undefined
  let pending: Promise<void> = Promise.resolve()
  let lastSent = 0
  const update = (progress: ToolProgress) => {
    if (!active) return
    buffered = progress
    resetIdle()
    const remaining = 100 - (Date.now() - lastSent)
    if (remaining <= 0) flush()
    else if (!throttleTimer)
      throttleTimer = setTimeout(() => {
        throttleTimer = undefined
        flush()
      }, remaining)
  }
  const flush = (force = false) => {
    if ((!active && !force) || !buffered) return
    const progress = buffered
    buffered = undefined
    lastSent = Date.now()
    pending = pending.then(() =>
      options.onEvent?.({ kind: "tool-update", step: options.step, toolCallId: call.toolCallId, progress }),
    )
  }
  const context = {
    step: options.step,
    maxSteps: options.maxSteps,
    finalizeReserve: options.reserve,
    resolution: options.resolution,
    toolCallId: call.toolCallId,
    signal: controller.signal,
    onUpdate: update,
  }
  let work: Effect.Effect<AgentToolExecution, unknown>
  try {
    if (tool.executeAgent) {
      const agentContext = { ...context, onAccepted: (apply: () => void) => accepted.push(apply) }
      const output = tool.executeAgent(call.input, agentContext)
      work = Effect.isEffect(output)
        ? output
        : Effect.tryPromise<AgentToolExecution, unknown>({ try: () => output, catch: (cause) => cause })
      work = work.pipe(
        Effect.map((execution) => (execution.kind === "result" ? { ...execution, accepted } : execution)),
      )
    } else {
      const toolContext = { ...context, onAccepted: (apply: () => void) => accepted.push(apply) }
      const output = tool.execute(call.input, toolContext)
      const toolResult = Effect.isEffect(output)
        ? output
        : Effect.tryPromise<ToolResult, unknown>({ try: () => output, catch: (cause) => cause })
      work = toolResult.pipe(Effect.map((value) => ({ kind: "result" as const, result: value, accepted })))
    }
  } catch (cause) {
    work = Effect.succeed({
      kind: "result",
      result: error("tool_failed", cause instanceof Error ? cause.message : String(cause)),
    })
  }
  const idleGuarded = tool.idleMs
    ? Effect.raceFirst(
        Effect.callback<AgentToolExecution>((resume, signal) => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const schedule = () => {
            if (timer) clearTimeout(timer)
            timer = setTimeout(() => {
              controller.abort("tool idle timeout")
              resume(
                Effect.succeed({
                  kind: "result",
                  result: error("timeout", "Tool execution exceeded its idle timeout."),
                }),
              )
            }, tool.idleMs)
          }
          resetIdle = schedule
          schedule()
          signal.addEventListener(
            "abort",
            () => {
              if (timer) clearTimeout(timer)
              resetIdle = () => {}
            },
            { once: true },
          )
        }),
      )(work)
    : work
  const guarded = options.signal
    ? Effect.raceFirst(
        Effect.callback<AgentToolExecution>((resume, fiberSignal) => {
          const stop = () => {
            controller.abort()
            resume(Effect.succeed({ kind: "stopped" }))
          }
          if (options.signal?.aborted) stop()
          else options.signal?.addEventListener("abort", stop, { once: true })
          fiberSignal.addEventListener("abort", () => options.signal?.removeEventListener("abort", stop), {
            once: true,
          })
        }),
      )(idleGuarded)
    : idleGuarded
  return guarded.pipe(
    Effect.catch((cause) =>
      Effect.succeed({
        kind: "result",
        result: error("tool_failed", cause instanceof Error ? cause.message : String(cause)),
      } as const),
    ),
    Effect.timeoutOption(tool.execMs ?? tool.timeoutMs ?? 2_147_483_647),
    Effect.map((option) =>
      option._tag === "Some"
        ? option.value
        : ({ kind: "result", result: error("timeout", "Tool execution timed out.") } as const),
    ),
    Effect.ensuring(
      Effect.promise(async () => {
        controller.abort()
        options.signal?.removeEventListener("abort", relayAbort)
        active = false
        if (throttleTimer) clearTimeout(throttleTimer)
        if (buffered) flush(true)
        await pending
      }),
    ),
  )
}
