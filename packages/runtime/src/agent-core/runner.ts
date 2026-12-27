import { Clock, Effect, Option } from "effect"
import { extractZoneBounds, markLoopBreakpoints } from "@effect-tavern/provider/src/cache.ts"
import {
  contentFilterMessage,
  effectiveOptions,
  upstreamOutputError,
  type Message,
} from "@effect-tavern/provider/src/call.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { checkProtocolCompatibility, ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import { streamingDelivery } from "@effect-tavern/provider/src/tool-deliver.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import type { StepEvent } from "@effect-tavern/provider/src/tool-step.ts"
import { inputGuard, validateBudget } from "./budget.ts"
import { runToolBatch, type SeenToolCall } from "./batch.ts"
import { argsFingerprint, serializableCheckpoint } from "./checkpoint.ts"
import { makeAgentMailbox } from "./mailbox.ts"
import { tagMessageSource } from "./provenance.ts"
import { appendToolResult, closingMessage, findCompletion, freezeSnapshot, validateCheckpointSlots } from "./step.ts"
import {
  AgentProtocolError,
  type AgentCheckpoint,
  type AgentEvent,
  type AgentMailbox,
  type AgentOutcome,
  type AgentRunnerOptions,
} from "./types.ts"

export { providerStep } from "./step.ts"

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })
const emit = (sink: AgentRunnerOptions["onEvent"], event: AgentEvent) => sink?.(event)

const minDefined = (...values: Array<number | undefined>): number | undefined => {
  let out: number | undefined
  for (const v of values) {
    if (v === undefined || !Number.isFinite(v)) continue
    out = out === undefined ? v : Math.min(out, v)
  }
  return out
}

const admitBoundary = (
  mailbox: AgentMailbox,
  hadToolCalls: boolean,
  messages: Message[],
  nextStep: number,
  sink: AgentRunnerOptions["onEvent"],
): readonly Message[] => {
  const admitted = mailbox.takeBoundary(hadToolCalls)
  if (admitted.length > 0) {
    messages.push(...admitted)
    emit(sink, { kind: "mailbox-admitted", step: nextStep, messages: admitted })
  }
  return admitted
}

/** Drive the one-step provider adapter and frozen tool surface until prose or the completion tool closes the run. */
export const runAgent = <Out>(options: AgentRunnerOptions): Effect.Effect<AgentOutcome<Out>, unknown> =>
  Effect.suspend(() => {
    const snapshot = freezeSnapshot(options.snapshot, options.cas)
    const eff = effectiveOptions(snapshot.model, snapshot.call)
    const conflicts = checkProtocolCompatibility(
      snapshot.model,
      eff.deliver === "tool" ? { deliver: "tool" } : undefined,
      Object.keys(snapshot.tools),
      eff,
    )
    if (conflicts.length) return Effect.fail(new ProtocolConflict({ conflicts }))
    try {
      validateBudget(snapshot.budget)
      if (snapshot.completion.kind === "tool" && !Object.hasOwn(snapshot.tools, snapshot.completion.tool))
        throw new Error(`completion tool ${snapshot.completion.tool} is not declared`)
    } catch (cause) {
      return Effect.fail(cause)
    }

    const runId = options.runId ?? options.resume?.checkpoint.runId ?? crypto.randomUUID()
    const mailbox = options.mailbox ?? makeAgentMailbox()
    const messages: Message[] = [...snapshot.messages]
    const total = zero()
    const seenCalls = new Map<string, SeenToolCall>()
    const ceiling = snapshot.budget.maxTotalOutputTokens ?? Number.POSITIVE_INFINITY
    const computeLimit = options.maxActiveComputeMs ?? snapshot.budget.maxActiveComputeMs ?? snapshot.budget.timeoutMs
    const modelId =
      (typeof snapshot.model.model === "string" ? snapshot.model.model : snapshot.model.model.modelId) || undefined
    let generation = options.resume?.checkpoint.generation ?? 0
    let steps = options.resume ? options.resume.checkpoint.step + 1 : 0
    let sentEnd = options.resume?.checkpoint.zoneBounds?.sentEnd ?? -1
    let visible = 0
    let activeComputeMs = 0
    let previousStep: string[] = []
    let identicalSteps = 0
    let messagesBeforeSealedResponse: readonly Message[] = messages
    let sealedAssistantResponse: readonly Message[] = []
    const maxSteps =
      snapshot.completion.kind === "tool"
        ? snapshot.budget.maxSteps !== undefined
          ? snapshot.budget.maxSteps
          : snapshot.completion.explorationSteps + 1
        : (snapshot.budget.maxSteps ?? Number.POSITIVE_INFINITY)
    const isTerminalResult = (name: string, result: ToolResult): boolean => {
      const contract = snapshot.completion
      if (contract.kind !== "tool" || !result.ok) return false
      if (name === contract.tool) return contract.isComplete?.(result) ?? true
      return name === contract.also?.tool && (contract.also.when?.(result.value) ?? true)
    }
    const remainingComputeMs = (): number | undefined =>
      computeLimit !== undefined ? Math.max(0, computeLimit - activeComputeMs) : undefined
    const checkpoint = (step: number, slots: AgentCheckpoint["slots"] = [], reserve = false): AgentCheckpoint => ({
      runId,
      generation,
      step,
      reserve,
      messagesBeforeSealedResponse,
      sealedAssistantResponse,
      slots,
      queuedSteering: mailbox.pendingSnapshot?.().steering ?? [],
      queuedFollowUp: mailbox.pendingSnapshot?.().followUp ?? [],
      zoneBounds: extractZoneBounds(messagesBeforeSealedResponse, sentEnd),
    })
    const appendSlots = (slots: AgentCheckpoint["slots"]) => {
      for (const slot of slots) {
        if (slot.state !== "completed") continue
        appendToolResult(messages, { toolCallId: slot.toolCallId, toolName: slot.name, input: slot.input }, slot.result)
      }
    }
    const outcomeOf = <T extends Omit<AgentOutcome<Out>, "messages" | "steps" | "usage">>(rest: T): AgentOutcome<Out> =>
      ({ ...rest, messages, steps, usage: total }) as AgentOutcome<Out>

    return Effect.gen(function* () {
      const checkInput =
        snapshot.budget.maxStepInputTokens === undefined && snapshot.budget.maxTotalInputTokens === undefined
          ? undefined
          : yield* Effect.tryPromise({
              try: () => inputGuard(snapshot.budget, snapshot.tools),
              catch: (cause) => cause,
            })

      const loop: Effect.Effect<AgentOutcome<Out>, unknown> = Effect.suspend(() =>
        Effect.gen(function* () {
          if (options.signal?.aborted) return outcomeOf({ status: "stopped" })
          if (steps >= maxSteps) return outcomeOf({ status: "budget_exhausted", reason: "steps" })
          if (visible >= ceiling) return outcomeOf({ status: "budget_exhausted", reason: "output_tokens" })
          if (computeLimit !== undefined && activeComputeMs >= computeLimit)
            return outcomeOf({ status: "budget_exhausted", reason: "timeout" })

          const contract = snapshot.completion
          const reserve = contract.kind === "tool" && steps >= contract.explorationSteps
          const isLastStep = reserve || steps >= maxSteps - 1
          const marked = markLoopBreakpoints(messages, sentEnd, isLastStep)
          const closing = closingMessage(snapshot, reserve, isLastStep)
          const requestMessages = closing ? [...marked, closing] : marked
          const inputLimit = checkInput?.(requestMessages, total.input)
          if (inputLimit) return outcomeOf({ status: "budget_exhausted", reason: inputLimit })

          const currentStep = steps
          sentEnd = messages.length - 1
          emit(options.onEvent, { kind: "step-start", step: currentStep, messages: requestMessages })

          const abort = new AbortController()
          const relayAbort = () => abort.abort()
          if (options.signal?.aborted) abort.abort()
          else options.signal?.addEventListener("abort", relayAbort, { once: true })

          const openCalls = new Map<string, string>()
          const delivery =
            contract.kind === "tool" && contract.streamTextField !== undefined
              ? streamingDelivery(contract.tool, contract.streamTextField, (text) =>
                  emit(options.onEvent, { kind: "deliver-text", step: currentStep, text }),
                )
              : undefined
          const stepEmit = (event: StepEvent) => {
            if (event.kind === "tool-input" || event.kind === "tool-call") openCalls.set(event.toolCallId, event.name)
            emit(options.onEvent, event)
            delivery?.accept(event)
          }
          const closeOpenCalls = (why: string) => {
            for (const [toolCallId, name] of openCalls) {
              emit(options.onEvent, {
                kind: "tool-end",
                step: currentStep,
                toolCallId,
                name,
                result: error("aborted", why),
                ms: 0,
              })
            }
            openCalls.clear()
          }

          const stepStartClock = yield* Clock.currentTimeMillis
          const stepCap = minDefined(snapshot.budget.stepTimeoutMs, remainingComputeMs())
          const stepCall = options
            .step(
              {
                snapshot,
                messages: requestMessages,
                step: currentStep,
                emit: stepEmit,
                timeout: { firstChunkMs: options.llmFirstChunkMs, chunkIdleMs: options.llmChunkIdleMs },
                sessionId: options.sessionId,
              },
              abort.signal,
            )
            .pipe(
              Effect.ensuring(Effect.sync(() => options.signal?.removeEventListener("abort", relayAbort))),
              Effect.tapError(() => Effect.sync(() => closeOpenCalls("the run ended before this call ran"))),
            )
          let maybeResult: Option.Option<import("@effect-tavern/provider/src/tool-step.ts").Streamed>
          if (stepCap !== undefined) {
            maybeResult = yield* stepCall.pipe(
              Effect.timeoutOption(stepCap),
              Effect.tap((opt) => Effect.sync(() => opt._tag === "None" && abort.abort())),
            )
          } else {
            const stepped = yield* stepCall
            maybeResult = Option.some(stepped)
          }
          const stepEndClock = yield* Clock.currentTimeMillis
          const stepElapsed = Math.max(0, stepEndClock - stepStartClock)
          activeComputeMs += stepElapsed

          if (Option.isNone(maybeResult)) {
            closeOpenCalls("the run ended before this call ran")
            return outcomeOf({ status: "budget_exhausted", reason: "timeout" })
          }
          const result = maybeResult.value
          emit(options.onEvent, { kind: "step-end", step: currentStep, result })
          steps++
          total.input += result.usage.input
          total.output += result.usage.output
          visible += Math.max(0, result.usage.output - (result.usage.reasoning ?? 0))
          total.cacheRead += result.usage.cacheRead
          total.cacheWrite += result.usage.cacheWrite
          if (result.usage.reasoning) total.reasoning = (total.reasoning ?? 0) + result.usage.reasoning

          if (result.stopped) {
            closeOpenCalls("the run was stopped")
            return outcomeOf({ status: "stopped" })
          }

          messagesBeforeSealedResponse = [...messages]
          // Strip AI SDK auto-generated tool-error messages for invalid calls; AgentCore emits the single tool-result.
          sealedAssistantResponse = result.response.filter((m) => m.role !== "tool")
          messages.push(...sealedAssistantResponse)

          const reason = result.finishReason
          if (visible > ceiling) {
            closeOpenCalls("the run ended before this call ran")
            return outcomeOf({ status: "budget_exhausted", reason: "output_tokens" })
          }
          if (reason !== "stop" && reason !== "tool-calls" && reason !== "length") {
            closeOpenCalls("the run ended before this call ran")
            return yield* Effect.fail(
              upstreamOutputError(
                reason === "content-filter"
                  ? contentFilterMessage("reply", result.rawFinishReason)
                  : `generation ended with ${reason}`,
                modelId,
                undefined,
                result.usage,
                result.text || undefined,
              ),
            )
          }
          if (
            reason === "length" &&
            (delivery?.started || result.toolCalls.length === 0 || reserve || steps >= maxSteps)
          ) {
            closeOpenCalls("the run ended before this call ran")
            return outcomeOf({ status: "budget_exhausted", reason: "output_tokens" })
          }
          const deliveryId = delivery?.id
          if (deliveryId !== undefined && !result.toolCalls.some((c) => c.toolCallId === deliveryId)) {
            closeOpenCalls("the run ended before this call ran")
            return yield* Effect.fail(
              new AgentProtocolError({ message: "The delivery tool did not finish its arguments." }),
            )
          }

          if (!result.toolCalls.length) {
            previousStep = []
            identicalSteps = 0
            if (contract.kind === "text") {
              const queued = admitBoundary(mailbox, false, messages, steps, options.onEvent)
              if (queued.length > 0) {
                const cp = serializableCheckpoint(checkpoint(currentStep, []))
                if (options.checkpointStore) yield* options.checkpointStore.stepBoundary(cp)
                return yield* loop
              }
              return outcomeOf({ status: "completed", value: result.text as Out })
            }
            messages.push(
              tagMessageSource(
                {
                  role: "user",
                  content: `The stage is incomplete. Call ${contract.tool} to finish after validating all required work.`,
                },
                { kind: "harness", builtIn: true, path: "agent.incomplete", label: "Incomplete stage" },
              ),
            )
            if (reserve) return outcomeOf({ status: "did_not_commit" })
            admitBoundary(mailbox, false, messages, steps, options.onEvent)
            const cp = serializableCheckpoint(checkpoint(currentStep, []))
            if (options.checkpointStore) yield* options.checkpointStore.stepBoundary(cp)
            return yield* loop
          }

          const signatures = result.toolCalls.map((c) => `${c.toolName}:${argsFingerprint(c.input)}`)
          const sameStep =
            signatures.length === previousStep.length && signatures.every((s, i) => s === previousStep[i])
          identicalSteps = sameStep ? identicalSteps + 1 : 1
          previousStep = signatures
          const doomLoop = identicalSteps > (snapshot.budget.maxIdenticalToolSteps ?? Number.POSITIVE_INFINITY)

          const batchStartClock = yield* Clock.currentTimeMillis
          const waitBefore = options.waitMs?.() ?? 0
          const stepBudgetMs =
            snapshot.budget.stepTimeoutMs !== undefined
              ? Math.max(0, snapshot.budget.stepTimeoutMs - stepElapsed)
              : undefined
          const batchCap = minDefined(stepBudgetMs, remainingComputeMs())
          const settled = yield* runToolBatch({
            calls: result.toolCalls,
            tools: snapshot.tools,
            step: currentStep,
            reserve,
            lastStep: isLastStep,
            ...(contract.kind === "tool" && { completionTool: contract.tool }),
            ...(contract.kind === "tool" && contract.also && { alsoCompletionTool: contract.also.tool }),
            ...(deliveryId !== undefined && { deliveryId }),
            maxSteps: Number.isFinite(maxSteps) ? maxSteps : undefined,
            maxToolResultBytes: snapshot.budget.maxToolResultBytes,
            defaultToolExecMs: options.defaultToolExecMs,
            doomLoop,
            seenCalls,
            isTerminalResult,
            cas: options.cas,
            signal: options.signal,
            onEvent: (event) => {
              if (event.kind === "tool-end") openCalls.delete(event.toolCallId)
              emit(options.onEvent, event)
            },
            waitMs: options.waitMs,
            budgetTimeoutMs:
              batchCap !== undefined
                ? () =>
                    Effect.map(Clock.currentTimeMillis, (now) => {
                      const spent = Math.max(
                        0,
                        now - batchStartClock - ((options.waitMs?.() ?? waitBefore) - waitBefore),
                      )
                      return Math.max(0, batchCap - spent)
                    })
                : undefined,
            ...(reason === "length" && {
              rejectCalls: error(
                "arguments_truncated",
                "Tool arguments were cut off by the output limit. Emit fewer or smaller calls.",
              ),
            }),
          })
          const batchEndClock = yield* Clock.currentTimeMillis
          const batchClockElapsed = Math.max(0, batchEndClock - batchStartClock)
          const inlineWaitDelta = Math.max(0, (options.waitMs?.() ?? waitBefore) - waitBefore)
          if (settled.status !== "suspended") {
            activeComputeMs += Math.max(0, batchClockElapsed - Math.max(inlineWaitDelta, settled.waitMs))
          }

          if (settled.status === "budget_timeout") return outcomeOf({ status: "budget_exhausted", reason: "timeout" })
          if (settled.status === "suspended") {
            appendSlots(settled.slots)
            const cp = serializableCheckpoint(checkpoint(currentStep, settled.slots, reserve))
            if (options.checkpointStore) yield* options.checkpointStore.suspend(cp)
            emit(options.onEvent, { kind: "suspended", checkpoint: cp })
            return outcomeOf({ status: "suspended", checkpoint: cp })
          }
          appendSlots(settled.slots)
          if (settled.status === "stopped") return outcomeOf({ status: "stopped" })
          const completion = findCompletion(settled.slots, contract)
          if (completion?.state === "completed" && completion.result.ok) {
            return outcomeOf({ status: "completed", value: completion.result.value as Out })
          }
          if (!completion && delivery?.started) {
            return yield* Effect.fail(
              new AgentProtocolError({ message: "Invalid delivery after prose began streaming." }),
            )
          }
          if (reserve) return outcomeOf({ status: "did_not_commit" })
          admitBoundary(mailbox, true, messages, steps, options.onEvent)
          const cp = serializableCheckpoint(checkpoint(currentStep, settled.slots))
          if (options.checkpointStore) yield* options.checkpointStore.stepBoundary(cp)
          return yield* loop
        }),
      )

      const resume: Effect.Effect<AgentOutcome<Out> | undefined, unknown> = options.resume
        ? Effect.gen(function* () {
            const saved = options.resume!.checkpoint
            yield* validateCheckpointSlots(saved)
            for (const slot of saved.slots) {
              if (slot.state === "completed") {
                seenCalls.set(slot.toolCallId, {
                  fingerprint: slot.argsFingerprint,
                  result: structuredClone(slot.result),
                })
              }
            }
            mailbox.restorePending?.({ steering: saved.queuedSteering, followUp: saved.queuedFollowUp })
            generation = saved.generation + 1
            messages.splice(0, messages.length, ...saved.messagesBeforeSealedResponse)
            messagesBeforeSealedResponse = saved.messagesBeforeSealedResponse
            sealedAssistantResponse = saved.sealedAssistantResponse
            messages.push(...saved.sealedAssistantResponse)
            const batchStart = yield* Clock.currentTimeMillis
            const resumeCap = remainingComputeMs()
            const restored = yield* runToolBatch({
              calls: saved.slots.map((slot) => ({
                toolCallId: slot.toolCallId,
                toolName: slot.name,
                input: slot.input,
              })),
              tools: snapshot.tools,
              step: saved.step,
              reserve: saved.reserve,
              ...(snapshot.completion.kind === "tool" && { completionTool: snapshot.completion.tool }),
              ...(snapshot.completion.kind === "tool" &&
                snapshot.completion.also && { alsoCompletionTool: snapshot.completion.also.tool }),
              maxSteps: Number.isFinite(maxSteps) ? maxSteps : undefined,
              maxToolResultBytes: snapshot.budget.maxToolResultBytes,
              defaultToolExecMs: options.defaultToolExecMs,
              seenCalls,
              isTerminalResult,
              cas: options.cas,
              signal: options.signal,
              onEvent: options.onEvent,
              waitMs: options.waitMs,
              budgetTimeoutMs:
                resumeCap !== undefined
                  ? () => Effect.map(Clock.currentTimeMillis, (now) => Math.max(0, resumeCap - (now - batchStart)))
                  : undefined,
              resumeSlots: saved.slots,
              resolution: options.resume!.resolution,
              revalidate: options.revalidate,
            })
            const restoredElapsed = Math.max(0, (yield* Clock.currentTimeMillis) - batchStart)
            if (restored.status !== "suspended") {
              activeComputeMs += Math.max(0, restoredElapsed - restored.waitMs)
            }
            if (restored.status === "budget_timeout")
              return outcomeOf({ status: "budget_exhausted", reason: "timeout" })
            if (restored.status === "suspended") {
              const cp = serializableCheckpoint(checkpoint(saved.step, restored.slots, saved.reserve))
              if (options.checkpointStore) yield* options.checkpointStore.suspend(cp)
              emit(options.onEvent, { kind: "suspended", checkpoint: cp })
              return outcomeOf({ status: "suspended", checkpoint: cp })
            }
            appendSlots(restored.slots)
            if (restored.status === "stopped") return outcomeOf({ status: "stopped" })
            const completion = findCompletion(restored.slots, snapshot.completion)
            if (completion?.state === "completed" && completion.result.ok) {
              return outcomeOf({ status: "completed", value: completion.result.value as Out })
            }
            admitBoundary(mailbox, true, messages, steps, options.onEvent)
            const cp = serializableCheckpoint(checkpoint(saved.step, restored.slots))
            if (options.checkpointStore) yield* options.checkpointStore.stepBoundary(cp)
            return yield* loop
          })
        : Effect.succeed(undefined)

      if (!options.resume && options.checkpointStore) {
        yield* options.checkpointStore.begin(serializableCheckpoint(checkpoint(0)))
      }
      const restored = yield* resume
      const outcome = restored ?? (yield* loop)
      if (outcome.status !== "suspended" && options.checkpointStore) {
        yield* options.checkpointStore.settle(serializableCheckpoint(checkpoint(steps)), outcome)
      }
      return outcome
    })
  })
