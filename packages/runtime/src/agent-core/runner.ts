import { Effect } from "effect"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { toolResultOutput } from "@effect-tavern/provider/src/tool-result.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { StepToolCall } from "@effect-tavern/provider/src/tool-step.ts"
import { streamStep } from "@effect-tavern/provider/src/tool-step.ts"
import { effectiveOptions } from "@effect-tavern/provider/src/call.ts"
import { checkProtocolCompatibility, ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import { makeReadOutputTool } from "./tool-policy.ts"
import { runToolBatch } from "./batch.ts"
import { argsFingerprint, serializableCheckpoint } from "./checkpoint.ts"
import { makeAgentMailbox } from "./mailbox.ts"
import type {
  AgentEvent,
  AgentOutcome,
  AgentMailbox,
  AgentRunnerOptions,
  AgentCheckpoint,
  InvocationSnapshot,
} from "./types.ts"

const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })

const emit = (sink: AgentRunnerOptions["onEvent"], event: AgentEvent) => sink?.(event)

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key])
  return value
}

const findCompletion = (slots: AgentCheckpoint["slots"], contract: InvocationSnapshot["completion"]) =>
  contract.kind === "tool"
    ? slots.find((slot) => {
        if (slot.state !== "completed" || !slot.result.ok) return false
        if (slot.name === contract.tool && (contract.isComplete?.(slot.result) ?? true)) return true
        return slot.name === contract.also?.tool && (contract.also.when?.(slot.result.value) ?? true)
      })
    : undefined

const appendToolResult = (messages: Message[], call: StepToolCall, result: ToolResult) => {
  messages.push({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: toolResultOutput(result),
      },
    ],
  } as unknown as Message)
}

const freezeSnapshot = (snapshot: InvocationSnapshot, cas?: AgentRunnerOptions["cas"]): InvocationSnapshot => {
  const surface = { ...snapshot.tools }
  if (cas && !Object.hasOwn(surface, "read_output")) surface.read_output = makeReadOutputTool(cas)
  const tools = Object.fromEntries(
    Object.entries(surface)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, tool]) => [name, Object.freeze({ ...tool })]),
  )
  return Object.freeze({
    ...snapshot,
    messages: deepFreeze(structuredClone(snapshot.messages)),
    tools: Object.freeze(tools),
    call: deepFreeze(structuredClone(snapshot.call)),
    cacheKey: Object.freeze({ ...snapshot.cacheKey }),
    budget: Object.freeze({ ...snapshot.budget }),
    completion: Object.freeze({ ...snapshot.completion }),
  })
}

/** Drive the one-step provider adapter and frozen tool surface until prose or the completion tool closes the run. */
export const runAgent = <Out>(options: AgentRunnerOptions): Effect.Effect<AgentOutcome<Out>, unknown> =>
  Effect.suspend(() => {
    const snapshot = freezeSnapshot(options.snapshot, options.cas)
    const conflicts = checkProtocolCompatibility(
      snapshot.model,
      undefined,
      Object.keys(snapshot.tools),
      effectiveOptions(snapshot.model, snapshot.call),
    )
    if (conflicts.length) return Effect.fail(new ProtocolConflict({ conflicts }))
    const runId = options.runId ?? options.resume?.checkpoint.runId ?? crypto.randomUUID()
    const mailbox = options.mailbox ?? makeAgentMailbox()
    const messages: Message[] = [...snapshot.messages]
    let generation = options.resume?.checkpoint.generation ?? 0
    let steps = options.resume ? options.resume.checkpoint.step + 1 : 0
    let messagesBeforeSealedResponse: readonly Message[] = messages
    let sealedAssistantResponse: readonly Message[] = []
    const maxSteps =
      snapshot.completion.kind === "tool"
        ? Math.max(snapshot.budget.maxSteps ?? 0, snapshot.completion.explorationSteps + 1)
        : (snapshot.budget.maxSteps ?? Number.POSITIVE_INFINITY)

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
    })
    const persist = (effect: Effect.Effect<void, unknown>) => effect
    const appendSlots = (slots: AgentCheckpoint["slots"]) => {
      for (const slot of slots) {
        if (slot.state !== "completed") continue
        appendToolResult(messages, { toolCallId: slot.toolCallId, toolName: slot.name, input: slot.input }, slot.result)
      }
    }

    const loop: Effect.Effect<AgentOutcome<Out>, unknown> = Effect.suspend(() => {
      if (options.signal?.aborted) return Effect.succeed({ status: "stopped", messages, steps })
      if (steps >= maxSteps) return Effect.succeed({ status: "budget_exhausted", reason: "steps", messages, steps })
      const contract = snapshot.completion
      const reserve = contract.kind === "tool" && steps >= contract.explorationSteps
      const terminalTools =
        contract.kind === "tool" ? new Set([contract.tool, contract.also?.tool].filter(Boolean)) : undefined
      const probes =
        contract.kind === "tool"
          ? Object.entries(snapshot.tools)
              .filter(([name, tool]) => tool.probe && !terminalTools?.has(name))
              .map(([name]) => name)
          : []
      const requestMessages = reserve
        ? [
            ...messages,
            {
              role: "user" as const,
              content: probes.length
                ? `This is the last step: ${probes.join(", ")} will not run, since nothing reads a result after it. Call ${contract.tool} with your final result.`
                : "Finalize now. This is the reserved final step. Do not call probes or inspection tools. Call the completion tool or the stage will fail.",
            },
          ]
        : messages
      emit(options.onEvent, { kind: "step-start", step: steps, messages: requestMessages })
      const abort = new AbortController()
      const relayAbort = () => abort.abort()
      options.signal?.addEventListener("abort", relayAbort, { once: true })
      const currentStep = steps
      return options
        .step(
          {
            snapshot,
            messages: requestMessages,
            step: currentStep,
            emit: (event) => emit(options.onEvent, event),
            timeout: { firstChunkMs: options.llmFirstChunkMs, chunkIdleMs: options.llmChunkIdleMs },
            sessionId: options.sessionId,
          },
          abort.signal,
        )
        .pipe(
          Effect.ensuring(Effect.sync(() => options.signal?.removeEventListener("abort", relayAbort))),
          Effect.tap((result) =>
            Effect.sync(() => emit(options.onEvent, { kind: "step-end", step: currentStep, result })),
          ),
          Effect.flatMap((result) => {
            steps++
            if (result.stopped) return Effect.succeed({ status: "stopped", messages, steps })
            messagesBeforeSealedResponse = [...messages]
            sealedAssistantResponse = result.response
            messages.push(...result.response)
            const batch = runToolBatch({
              calls: result.toolCalls,
              tools: snapshot.tools,
              step: currentStep,
              reserve,
              ...(contract.kind === "tool" && { completionTool: contract.tool }),
              ...(contract.kind === "tool" && contract.also && { alsoCompletionTool: contract.also.tool }),
              maxSteps,
              isTerminalResult: (name, result) => {
                if (contract.kind !== "tool" || !result.ok) return false
                if (name === contract.tool) return contract.isComplete?.(result) ?? true
                return name === contract.also?.tool && (contract.also.when?.(result.value) ?? true)
              },
              cas: options.cas,
              rewriteResult: options.rewriteResult,
              signal: options.signal,
              onEvent: options.onEvent,
              ...(result.finishReason === "length" &&
                result.toolCalls.length > 0 && {
                  rejectCalls: error(
                    "arguments_truncated",
                    "Tool arguments were cut off by the output limit. Emit fewer or smaller calls.",
                  ),
                }),
            })
            return batch.pipe(
              Effect.flatMap((settled) => {
                if (settled.status === "suspended") {
                  appendSlots(settled.slots)
                  const cp = serializableCheckpoint(checkpoint(currentStep, settled.slots, reserve))
                  return (options.checkpointStore ? persist(options.checkpointStore.suspend(cp)) : Effect.void).pipe(
                    Effect.as({ status: "suspended", checkpoint: cp, messages, steps } as const),
                    Effect.tap(() => Effect.sync(() => emit(options.onEvent, { kind: "suspended", checkpoint: cp }))),
                  )
                }
                appendSlots(settled.slots)
                if (settled.status === "stopped") return Effect.succeed({ status: "stopped", messages, steps })
                if (result.finishReason === "length" && result.toolCalls.length === 0)
                  return Effect.succeed({ status: "budget_exhausted", reason: "output_tokens", messages, steps })
                const completion = findCompletion(settled.slots, contract)
                if (completion?.state === "completed" && completion.result.ok)
                  return Effect.succeed({ status: "completed", value: completion.result.value as Out, messages, steps })
                if (contract.kind === "text" && result.toolCalls.length === 0 && result.text.trim())
                  return Effect.succeed({ status: "completed", value: result.text as Out, messages, steps })
                if (contract.kind === "tool" && result.toolCalls.length === 0) {
                  messages.push({
                    role: "user",
                    content: `The stage is incomplete. Call ${contract.tool} to finish after validating all required work.`,
                  })
                }
                if (reserve) return Effect.succeed({ status: "did_not_commit", messages, steps })
                const cp = serializableCheckpoint(checkpoint(currentStep, settled.slots))
                return (options.checkpointStore ? persist(options.checkpointStore.stepBoundary(cp)) : Effect.void).pipe(
                  Effect.flatMap(() => boundaryThen(mailbox, result.toolCalls.length > 0, messages)),
                  Effect.flatMap(() => loop),
                )
              }),
            )
          }),
        )
    })

    const resume: Effect.Effect<AgentOutcome<Out> | undefined, unknown> = options.resume
      ? Effect.gen(function* () {
          const saved = options.resume!.checkpoint
          const returnedCalls = saved.sealedAssistantResponse.flatMap((message) => {
            const content = (message as { content?: unknown }).content
            return Array.isArray(content)
              ? content.filter(
                  (part): part is { type: string; toolCallId: string; toolName: string; input: unknown } =>
                    typeof part === "object" &&
                    part !== null &&
                    (part as { type?: unknown }).type === "tool-call" &&
                    typeof (part as { toolCallId?: unknown }).toolCallId === "string" &&
                    typeof (part as { toolName?: unknown }).toolName === "string",
                )
              : []
          })
          const seen = new Set<string>()
          yield* Effect.forEach(saved.slots, (slot) => {
            const frozenCall = returnedCalls.find((call) => call.toolCallId === slot.toolCallId)
            const duplicate = seen.has(slot.toolCallId)
            seen.add(slot.toolCallId)
            const valid =
              !duplicate &&
              argsFingerprint(slot.input) === slot.argsFingerprint &&
              frozenCall !== undefined &&
              frozenCall.toolName === slot.name &&
              argsFingerprint(frozenCall.input) === slot.argsFingerprint
            return valid
              ? Effect.void
              : Effect.fail(`checkpoint tool call ${slot.toolCallId} does not match its sealed response`)
          })
          if (seen.size !== returnedCalls.length) {
            return yield* Effect.fail("checkpoint slots do not cover every sealed tool call")
          }
          mailbox.restorePending?.({ steering: saved.queuedSteering, followUp: saved.queuedFollowUp })
          generation = saved.generation + 1
          messages.splice(0, messages.length, ...saved.messagesBeforeSealedResponse)
          messagesBeforeSealedResponse = saved.messagesBeforeSealedResponse
          sealedAssistantResponse = saved.sealedAssistantResponse
          messages.push(...saved.sealedAssistantResponse)
          const restored = yield* runToolBatch({
            calls: saved.slots.map((slot) => ({ toolCallId: slot.toolCallId, toolName: slot.name, input: slot.input })),
            tools: snapshot.tools,
            step: saved.step,
            reserve: saved.reserve,
            ...(snapshot.completion.kind === "tool" && { completionTool: snapshot.completion.tool }),
            ...(snapshot.completion.kind === "tool" &&
              snapshot.completion.also && {
                alsoCompletionTool: snapshot.completion.also.tool,
              }),
            maxSteps,
            cas: options.cas,
            rewriteResult: options.rewriteResult,
            signal: options.signal,
            onEvent: options.onEvent,
            resumeSlots: saved.slots,
            resolution: options.resume!.resolution,
            revalidate: options.revalidate,
          })
          if (restored.status === "suspended") {
            const cp = serializableCheckpoint(checkpoint(saved.step, restored.slots, saved.reserve))
            yield* options.checkpointStore ? options.checkpointStore.suspend(cp) : Effect.void
            emit(options.onEvent, { kind: "suspended", checkpoint: cp })
            return { status: "suspended", checkpoint: cp, messages, steps } as const
          }
          appendSlots(restored.slots)
          if (restored.status === "stopped") return { status: "stopped", messages, steps } as const
          const completion = findCompletion(restored.slots, snapshot.completion)
          if (completion?.state === "completed" && completion.result.ok) {
            return { status: "completed", value: completion.result.value as Out, messages, steps } as const
          }
          const cp = serializableCheckpoint(checkpoint(saved.step, restored.slots))
          yield* options.checkpointStore ? options.checkpointStore.stepBoundary(cp) : Effect.void
          yield* boundaryThen(mailbox, true, messages)
          return yield* loop
        })
      : Effect.succeed(undefined)

    const initial = checkpoint(0)
    const start =
      options.resume || !options.checkpointStore
        ? Effect.void
        : options.checkpointStore.begin(serializableCheckpoint(initial))
    const runAfterStart = start.pipe(
      Effect.flatMap(() => resume),
      Effect.flatMap((restored) => (restored ? Effect.succeed(restored) : loop)),
    )
    return runAfterStart.pipe(
      Effect.flatMap((outcome) => {
        if (outcome.status === "suspended" || !options.checkpointStore) return Effect.succeed(outcome)
        const finalCheckpoint = serializableCheckpoint(checkpoint(steps))
        return options.checkpointStore.settle(finalCheckpoint, outcome).pipe(Effect.as(outcome))
      }),
    )
  })

/** Bind the provider's pure single-step wire driver to the frozen invocation. */
export const providerStep: AgentRunnerOptions["step"] = (request, signal) =>
  streamStep(
    {
      model: request.snapshot.model,
      step: request.step,
      messages: [...request.messages],
      tools: request.snapshot.tools as never,
      call: {
        ...request.snapshot.call,
        toolChoice: "auto",
        ...(request.snapshot.cacheKey.maxOutputTokens !== undefined && {
          maxOutputTokens: request.snapshot.cacheKey.maxOutputTokens,
        }),
        ...(request.snapshot.cacheKey.effort !== undefined && { effort: request.snapshot.cacheKey.effort as never }),
      },
      timeout: request.timeout,
      sessionId: request.sessionId,
    },
    request.emit,
    signal,
  )

const boundaryThen = (mailbox: AgentMailbox, hadToolCalls: boolean, messages: Message[]) =>
  Effect.sync(() => messages.push(...mailbox.takeBoundary(hadToolCalls)))
