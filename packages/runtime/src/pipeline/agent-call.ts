import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Message } from "@effect-tavern/provider/src/call.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import type { LoopStep, ToolLoopBudget, ToolTrace } from "@effect-tavern/provider/src/tool-events.ts"
import type { LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { Effect } from "effect"
import {
  providerStep,
  type AgentEvent,
  type AgentMailbox,
  type AgentTool,
  type BlobCasPort,
  type CompletionContract,
} from "../agent-core/index.ts"
import type { PromptDocument } from "../capabilities/prompt.ts"
import { breakpointed, stripTraceRawText } from "../capabilities/prompt-parts.ts"
import { traceChatMessages } from "../chat-calls.ts"
import type { TurnSignal } from "./signal.ts"
import { hashUtf8 } from "../storage.ts"
import type { MessageTrace, OmittedItem } from "../trace.ts"

export const resolvePromptDocument = (
  raw: PromptDocument,
): {
  readonly messages: Message[]
  readonly traces?: readonly MessageTrace[]
  readonly omitted?: readonly OmittedItem[]
} =>
  "messages" in raw ? { messages: [...raw.messages], traces: raw.traces, omitted: raw.omitted } : { messages: [...raw] }

export const stageTracesFor = (
  baseMessages: readonly Message[],
  baseTraces: readonly MessageTrace[] | undefined,
  sent: CompiledCache | undefined,
  steps: readonly LoopStep[],
): MessageTrace[] => {
  const initial = baseTraces ? stripTraceRawText(baseTraces) : []
  const withBreakpoints = sent && initial.length ? breakpointed(initial, sent.breakpoints) : initial
  const lastStepMessages = steps.at(-1)?.messages
  const built: MessageTrace[] =
    lastStepMessages && lastStepMessages.length > baseMessages.length
      ? [...stripTraceRawText(traceChatMessages(baseMessages, withBreakpoints, lastStepMessages))]
      : [...withBreakpoints]
  return externalToolTraces(built, steps)
}

/** What a caller holds of a loop while it runs. */
export interface LoopHold {
  /** What the caller says to it meanwhile, taken in between its requests. */
  readonly mailbox?: AgentMailbox | undefined
  /** The loop as it goes, beside what its call reports when it ends. */
  readonly onEvent?: ((event: AgentEvent) => void) | undefined
}

export interface AgentStageOptions extends LoopHold {
  readonly tools: Readonly<Record<string, LoopTool>>
  readonly completion?: CompletionContract
  readonly budget: ToolLoopBudget
  readonly call?: CallOptions
  readonly stop?: Pick<TurnSignal, "stopped" | "onStop"> & { readonly waitMs?: () => number }
  readonly cas?: BlobCasPort | false
  readonly llmFirstChunkMs?: number
  readonly llmChunkIdleMs?: number
}

export const agentTools = (tools: Readonly<Record<string, LoopTool>>): Readonly<Record<string, AgentTool>> =>
  Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.probe !== undefined && { probe: tool.probe }),
        ...(tool.execMs !== undefined && { execMs: tool.execMs }),
        ...(tool.idleMs !== undefined && { idleMs: tool.idleMs }),
        ...(tool.timeoutMs !== undefined && { timeoutMs: tool.timeoutMs }),
        execute: (input, context) => tool.execute(input, context),
      },
    ]),
  )

/** In-memory content-addressed blob port scoped to one stage run (eliminates the >16 KiB `result_too_large` cliff). */
export const makeTurnCas = (): BlobCasPort => {
  const store = new Map<string, string>()
  return {
    put: (text) =>
      Effect.sync(() => {
        const hash = hashUtf8(text)
        store.set(hash, text)
        return hash
      }),
    read: (hash) => Effect.sync(() => store.get(hash)),
  }
}

/** Observe compiled wire messages per step without owning breakpoints (breakpoints live in `cache.ts` + `runner.ts`). */
export const observedStep = (onSend: (step: number, sent: CompiledCache) => void): typeof providerStep => {
  return (request, signal) =>
    providerStep(
      {
        ...request,
        snapshot: {
          ...request.snapshot,
          call: { ...request.snapshot.call, onSend: (sent) => onSend(request.step, sent) },
        },
      },
      signal,
    )
}

export const plusUsage = (left: Usage, right: Usage): Usage => {
  const reasoning = (left.reasoning ?? 0) + (right.reasoning ?? 0)
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    ...(reasoning ? { reasoning } : {}),
  }
}

export const externalToolTraces = (
  base: readonly import("../trace.ts").MessageTrace[] | undefined,
  trace: readonly LoopStep[],
): import("../trace.ts").MessageTrace[] => {
  const messages = [...(base ?? [])]
  for (const step of trace)
    for (const call of step.calls) {
      if (!call.name.startsWith("mcp__") || !call.result.detail) continue
      const external = call.result.detail as NonNullable<import("../trace.ts").MessageTrace["external"]>
      messages.push({
        index: messages.length,
        zone: "turn",
        subzone: "context",
        role: "tool",
        contentKind: "text",
        chars: 0,
        spans: [],
        external,
      })
    }
  return messages
}

export const foldAgentEvent = (
  event: AgentEvent,
  trace: LoopStep[],
  sent: readonly CompiledCache[],
  toolStarted: Map<string, number>,
  stepStarted: Map<number, number>,
): void => {
  if (event.kind === "step-start") {
    stepStarted.set(event.step, Date.now())
    trace.push({ index: event.step, messages: [...event.messages], calls: [] })
    return
  }
  const step = "step" in event ? trace.find((item) => item.index === event.step) : undefined
  if (event.kind === "step-end") {
    if (step) {
      step.messages = [...(sent[event.step]?.messages ?? step.messages)]
      step.response = [...event.result.response]
      step.usage = event.result.usage
      step.finishReason = event.result.finishReason
      step.ms = Date.now() - (stepStarted.get(event.step) ?? Date.now())
    }
    return
  }
  if (event.kind === "tool-input") {
    if (step)
      step.calls.push({
        toolCallId: event.toolCallId,
        name: event.name,
        input: null,
        result: { ok: false, code: "aborted", message: "Stage interrupted." },
        status: "aborted",
        replayed: false,
        ms: 0,
      })
    return
  }
  if (event.kind === "tool-call" && step) {
    const index = step.calls.findIndex((item) => item.toolCallId === event.toolCallId)
    const opened: ToolTrace = {
      toolCallId: event.toolCallId,
      name: event.name,
      input: event.input,
      result: { ok: false, code: "aborted", message: "Stage interrupted." },
      status: "aborted",
      replayed: false,
      ms: 0,
    }
    if (index < 0) step.calls.push(opened)
    else step.calls[index] = opened
    return
  }
  if (event.kind === "tool-start") {
    toolStarted.set(event.toolCallId, Date.now())
    return
  }
  if (event.kind === "tool-end" && step) {
    const status: ToolTrace["status"] = event.result.ok
      ? "completed"
      : event.result.code === "denied"
        ? "denied"
        : event.result.code === "aborted"
          ? "aborted"
          : "failed"
    const completed: ToolTrace = {
      toolCallId: event.toolCallId,
      name: event.name,
      input: step.calls.find((item) => item.toolCallId === event.toolCallId)?.input ?? null,
      result: event.result,
      status,
      replayed: event.replayed ?? false,
      ms: event.ms ?? Date.now() - (toolStarted.get(event.toolCallId) ?? Date.now()),
      ...(event.waitMs !== undefined && { waitMs: event.waitMs }),
    }
    const index = step.calls.findIndex((item) => item.toolCallId === event.toolCallId)
    if (index < 0) step.calls.push(completed)
    else step.calls[index] = completed
  }
}
