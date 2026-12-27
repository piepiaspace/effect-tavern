import { Effect } from "effect"
import { makeClockWatchdog } from "@effect-tavern/provider/src/stream-timeout.ts"
import type { StepToolCall } from "@effect-tavern/provider/src/tool-step.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { argsFingerprint } from "./checkpoint.ts"
import { applyToolResultPolicy } from "./tool-policy.ts"
import {
  AgentProtocolError,
  type AgentResolution,
  type AgentRunnerOptions,
  type AgentTool,
  type AgentToolExecution,
  type AgentToolSlot,
  type ToolProgress,
} from "./types.ts"

export interface SeenToolCall {
  readonly fingerprint: string
  readonly result: ToolResult
}

export interface BatchOptions {
  readonly calls: readonly StepToolCall[]
  readonly tools: Readonly<Record<string, AgentTool>>
  readonly step: number
  readonly reserve: boolean
  readonly lastStep?: boolean
  readonly completionTool?: string
  readonly alsoCompletionTool?: string
  readonly deliveryId?: string
  readonly maxSteps?: number
  readonly maxToolResultBytes?: number
  readonly defaultToolExecMs?: number
  readonly doomLoop?: boolean
  readonly seenCalls?: Map<string, SeenToolCall>
  readonly rejectCalls?: ToolResult
  readonly isTerminalResult?: (name: string, result: ToolResult) => boolean
  readonly cas?: AgentRunnerOptions["cas"]
  readonly signal?: AbortSignal
  readonly onEvent?: AgentRunnerOptions["onEvent"]
  readonly waitMs?: () => number
  readonly budgetTimeoutMs?: () => Effect.Effect<number | undefined>
  readonly resumeSlots?: readonly AgentToolSlot[]
  readonly resolution?: AgentResolution
  readonly revalidate?: AgentRunnerOptions["revalidate"]
}

export type BatchResult =
  | { readonly status: "completed"; readonly slots: readonly AgentToolSlot[]; readonly waitMs: number }
  | { readonly status: "suspended"; readonly slots: readonly AgentToolSlot[]; readonly waitMs: number }
  | { readonly status: "stopped"; readonly slots: readonly AgentToolSlot[]; readonly waitMs: number }
  | { readonly status: "budget_timeout"; readonly slots: readonly AgentToolSlot[]; readonly waitMs: number }

const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })
const clone = <T>(value: T): T => structuredClone(value)

const isCasSpilled = (result: ToolResult): boolean =>
  result.ok &&
  typeof result.detail === "object" &&
  result.detail !== null &&
  (result.detail as { storage?: unknown }).storage === "cas"

/** A call that went wrong holds back the completion in the same reply. One refused only for coming on the last step does
 *  not, whether refused here or by the tool itself (`code_run` inspecting), nor one the run closed. */
const NO_FAILURE = new Set(["last_step", "finalize_only", "aborted"])
const failed = (result: ToolResult): boolean => !result.ok && !NO_FAILURE.has(result.code)

/** Run a tool batch in model order, enforcing cross-step idempotency, doom-loop, completion guards, and 4D clocks. */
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
  let failedThisStep = slots.some((s) => s.state === "completed" && failed(s.result))
  let totalWaitMs = 0

  const closeRemaining = (fromIndex: number, code: string, message: string) => {
    for (let rest = fromIndex; rest < slots.length; rest++) {
      const queued = slots[rest]
      if (queued.state === "completed") continue
      const skipped = error(code, message)
      slots[rest] = { ...queued, state: "completed", result: skipped }
      options.onEvent?.({
        kind: "tool-end",
        step: options.step,
        toolCallId: queued.toolCallId,
        name: queued.name,
        result: skipped,
        ms: 0,
      })
    }
  }

  const advance = (index: number): Effect.Effect<BatchResult, unknown, never> =>
    Effect.suspend(() => {
      if (options.signal?.aborted) {
        closeRemaining(index, "aborted", "the run was stopped")
        return Effect.succeed({ status: "stopped", slots, waitMs: totalWaitMs })
      }
      if (index >= slots.length) return Effect.succeed({ status: "completed", slots, waitMs: totalWaitMs })
      const slot = slots[index]
      if (slot.state === "completed") return advance(index + 1)
      const rawCall = options.calls[index]
      if (rawCall?.providerExecuted) {
        closeRemaining(index, "aborted", "the run ended before this call ran")
        return Effect.fail(
          new AgentProtocolError({ message: "provider-executed tools are not supported in a tool loop" }),
        )
      }
      const call = { toolCallId: slot.toolCallId, toolName: slot.name, input: slot.input }
      const tool = options.tools[slot.name]
      const isFinish = slot.name === options.completionTool || slot.name === options.alsoCompletionTool

      const recordResult = (
        value: ToolResult,
        opts: {
          terminal?: boolean
          waitMs?: number
          ms?: number
          stop?: boolean
          replayed?: boolean
          skipCache?: boolean
        } = {},
      ): Effect.Effect<BatchResult, unknown, never> => {
        const detached = JSON.parse(JSON.stringify(value)) as ToolResult
        if (!detached || typeof detached.ok !== "boolean") {
          closeRemaining(index, "aborted", "the run ended before this call ran")
          return Effect.fail(new AgentProtocolError({ message: "tool returned an invalid result" }))
        }
        if (!opts.skipCache && !options.seenCalls?.has(slot.toolCallId)) {
          options.seenCalls?.set(slot.toolCallId, { fingerprint: slot.argsFingerprint, result: clone(detached) })
        }
        if (opts.waitMs && opts.waitMs > 0) totalWaitMs += opts.waitMs
        failedThisStep ||= failed(detached)
        slots[index] = { ...slot, state: "completed", result: detached }
        options.onEvent?.({
          kind: "tool-end",
          step: options.step,
          toolCallId: slot.toolCallId,
          name: slot.name,
          result: detached,
          ...(opts.replayed && { replayed: true }),
          ...(opts.ms !== undefined && { ms: opts.ms }),
          ...(opts.waitMs !== undefined && opts.waitMs > 0 && { waitMs: opts.waitMs }),
        })
        if (opts.terminal || opts.stop) {
          closeRemaining(
            index + 1,
            "aborted",
            opts.terminal
              ? "The run already completed in an earlier tool slot."
              : "The run stopped before this tool call could execute.",
          )
          return Effect.succeed({ status: opts.terminal ? "completed" : "stopped", slots, waitMs: totalWaitMs })
        }
        return advance(index + 1)
      }

      const executeSlot = (explicitWaitMs?: number): Effect.Effect<BatchResult, unknown, never> =>
        Effect.gen(function* () {
          const startedPerf = performance.now()
          const beforeWait = options.waitMs?.() ?? 0
          const exec = yield* runCall(tool, call, options).pipe(
            Effect.tapError(() =>
              Effect.sync(() => closeRemaining(index, "aborted", "the run ended before this call ran")),
            ),
          )
          const inlineWait = Math.max(0, (options.waitMs?.() ?? beforeWait) - beforeWait)
          const waitMs = (explicitWaitMs ?? 0) + inlineWait
          const elapsed = Math.max(0, performance.now() - startedPerf - inlineWait)
          if (exec.kind === "stopped") {
            closeRemaining(index, "aborted", "the run was stopped")
            return { status: "stopped" as const, slots, waitMs: totalWaitMs }
          }
          if (exec.kind === "budget_timeout") {
            closeRemaining(index, "aborted", "the run ended before this call ran")
            return { status: "budget_timeout" as const, slots, waitMs: totalWaitMs }
          }
          if (exec.kind === "suspend") {
            slots[index] = { ...slot, state: "awaiting_input", question: exec.question }
            for (let rest = index + 1; rest < slots.length; rest++) {
              const queued = slots[rest]
              if (queued.state !== "completed") slots[rest] = { ...queued, state: "queued" }
            }
            return { status: "suspended" as const, slots, waitMs: totalWaitMs }
          }
          let rawResult = exec.result
          if (
            options.reserve &&
            slot.name === options.alsoCompletionTool &&
            rawResult.ok &&
            !(options.isTerminalResult?.(slot.name, rawResult) ?? false)
          ) {
            rawResult = error(
              "finalize_only",
              `${slot.name} inspect is unavailable in the Finalize Reserve step; return a final commit.`,
            )
          }
          const policyValue = yield* applyToolResultPolicy(
            rawResult,
            slot.name,
            options.cas,
            options.maxToolResultBytes,
          )
          if (policyValue.ok && !isCasSpilled(policyValue)) {
            for (const apply of exec.accepted ?? []) apply()
          }
          const terminal = policyValue.ok && (options.isTerminalResult?.(slot.name, rawResult) ?? false)
          return yield* recordResult(policyValue, {
            terminal,
            ms: elapsed,
            ...(waitMs > 0 && { waitMs }),
          })
        })

      if (slot.state === "awaiting_input") {
        const decision = options.resolution
        if (!decision || decision.toolCallId !== slot.toolCallId) {
          return Effect.succeed({ status: "suspended", slots, waitMs: totalWaitMs })
        }
        if (!decision.approve) {
          return recordResult(error(decision.code ?? "denied", decision.feedback ?? "The player declined."), {
            waitMs: decision.waitMs,
            ms: 0,
            stop: decision.stop,
          })
        }
        return Effect.gen(function* () {
          const allowed = options.revalidate ? yield* options.revalidate(slot) : true
          if (allowed !== true) {
            const reason =
              allowed === "unavailable"
                ? error("unavailable", "This tool was withdrawn while waiting for approval.")
                : error("denied", "Permission changed while this tool was waiting for approval.")
            return yield* recordResult(reason, { waitMs: decision.waitMs, ms: 0 })
          }
          options.onEvent?.({
            kind: "tool-start",
            step: options.step,
            toolCallId: slot.toolCallId,
            name: slot.name,
          })
          return yield* executeSlot(decision.waitMs)
        })
      }

      const previous = options.seenCalls?.get(slot.toolCallId)
      if (previous && previous.fingerprint !== slot.argsFingerprint) {
        closeRemaining(index, "aborted", "the run ended before this call ran")
        return Effect.fail(
          new AgentProtocolError({ message: `toolCallId ${slot.toolCallId} was reused with different input` }),
        )
      }
      if (options.deliveryId !== undefined && options.deliveryId !== slot.toolCallId) {
        return recordResult(error("aborted", "Prose delivery already started."), { ms: 0, skipCache: true })
      }
      if (options.rejectCalls) {
        return recordResult(options.rejectCalls, { ms: 0, skipCache: true })
      }
      if (isFinish && failedThisStep) {
        return recordResult(
          error(
            "completion_blocked",
            "Completion requires successful preceding calls. Correct the errors and try again.",
          ),
          { ms: 0 },
        )
      }
      if (options.reserve && slot.name !== options.completionTool && slot.name !== options.alsoCompletionTool) {
        return recordResult(
          error(
            tool?.probe ? "last_step" : "finalize_only",
            tool?.probe
              ? `${slot.name} does not run on the last step: nothing reads its result.`
              : "Only the completion tool may run in the Finalize Reserve step.",
          ),
          { ms: 0 },
        )
      }
      if (options.lastStep && !options.reserve && tool?.probe) {
        return recordResult(
          error("last_step", `${slot.name} does not run on the last step: nothing reads its result.`),
          {
            ms: 0,
          },
        )
      }
      if (previous && Object.hasOwn(options.tools, slot.name)) {
        const replayed = clone(previous.result)
        const terminal = replayed.ok && (options.isTerminalResult?.(slot.name, replayed) ?? false)
        return recordResult(replayed, { terminal, replayed: true, ms: 0, skipCache: true })
      }
      if (options.doomLoop) {
        return recordResult(
          error(
            "doom_loop",
            "These calls keep repeating. Change the input or answer from the results already available.",
          ),
          { ms: 0 },
        )
      }
      if (slot.invalid) {
        return recordResult(error("invalid_tool_call", slot.error ?? "The tool call arguments are invalid."), { ms: 0 })
      }
      if (!tool) {
        return recordResult(error("unknown_tool", `Unknown tool: ${slot.name}`), { ms: 0 })
      }
      options.onEvent?.({ kind: "tool-start", step: options.step, toolCallId: slot.toolCallId, name: slot.name })
      return executeSlot()
    })
  return advance(0)
}

type InternalExecution = AgentToolExecution | { readonly kind: "budget_timeout" }

const runCall = (
  tool: AgentTool | undefined,
  call: { readonly toolCallId: string; readonly toolName: string; readonly input: unknown },
  options: BatchOptions,
): Effect.Effect<InternalExecution, unknown> => {
  if (!tool)
    return Effect.succeed({ kind: "result", result: error("unknown_tool", `Tool ${call.toolName} was removed.`) })
  return Effect.gen(function* () {
    const idleWatchdog = yield* makeClockWatchdog()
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
    const flush = (force = false) => {
      if ((!active && !force) || !buffered) return
      const progress = buffered
      buffered = undefined
      lastSent = Date.now()
      pending = pending.then(() =>
        options.onEvent?.({ kind: "tool-update", step: options.step, toolCallId: call.toolCallId, progress }),
      )
    }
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
    const context = {
      step: options.step,
      maxSteps: options.maxSteps,
      finalizeReserve: options.reserve,
      resolution: options.resolution,
      toolCallId: call.toolCallId,
      signal: controller.signal,
      onUpdate: update,
    }
    let work: Effect.Effect<InternalExecution, unknown>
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
      work = Effect.fail(cause)
    }

    const idleGuarded: Effect.Effect<InternalExecution, unknown> = tool.idleMs
      ? Effect.raceFirst(
          Effect.callback<InternalExecution>((resume, fiberSignal) => {
            const schedule = () => {
              idleWatchdog.arm(tool.idleMs, () => {
                controller.abort("tool idle timeout")
                resume(
                  Effect.succeed({
                    kind: "result",
                    result: error("timeout", "Tool execution exceeded its idle timeout."),
                  }),
                )
              })
            }
            resetIdle = schedule
            schedule()
            fiberSignal.addEventListener(
              "abort",
              () => {
                idleWatchdog.clear()
                resetIdle = () => {}
              },
              { once: true },
            )
          }),
        )(work)
      : work

    const stopGuarded: Effect.Effect<InternalExecution, unknown> = options.signal
      ? Effect.raceFirst(
          Effect.callback<InternalExecution>((resume, fiberSignal) => {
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

    const execLimit = tool.execMs ?? tool.timeoutMs ?? options.defaultToolExecMs
    const execGuarded: Effect.Effect<InternalExecution, unknown> =
      execLimit !== undefined && Number.isFinite(execLimit) && execLimit > 0
        ? stopGuarded.pipe(
            Effect.timeoutOption(execLimit),
            Effect.map((option) =>
              option._tag === "Some"
                ? option.value
                : ({
                    kind: "result",
                    result: error("timeout", `the tool did not answer within ${execLimit} ms`),
                  } as const),
            ),
          )
        : stopGuarded

    const budgetLimit = options.budgetTimeoutMs ? yield* options.budgetTimeoutMs() : undefined
    const budgetGuarded: Effect.Effect<InternalExecution, unknown> =
      budgetLimit !== undefined && Number.isFinite(budgetLimit)
        ? budgetLimit <= 0
          ? Effect.succeed({ kind: "budget_timeout" as const })
          : execGuarded.pipe(
              Effect.timeoutOption(budgetLimit),
              Effect.map((option) => (option._tag === "Some" ? option.value : ({ kind: "budget_timeout" } as const))),
            )
        : execGuarded

    return yield* budgetGuarded.pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          idleWatchdog.clear()
          resetIdle = () => {}
          controller.abort()
          options.signal?.removeEventListener("abort", relayAbort)
          active = false
          if (throttleTimer) clearTimeout(throttleTimer)
          if (buffered) flush(true)
          await pending
        }),
      ),
    )
  })
}
