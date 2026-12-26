import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import { zoned, zoneOf } from "@effect-tavern/provider/src/cache.ts"
import type { ToolTrace, LoopStep } from "@effect-tavern/provider/src/tool-events.ts"
import type { AgentEvent } from "../agent-core/index.ts"
import type { AgentTool, CompletionContract } from "../agent-core/index.ts"
import { providerStep } from "../agent-core/index.ts"
import type { ToolLoopOptions } from "@effect-tavern/provider/src/tool-events.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"

export const agentCompletion = (options: ToolLoopOptions): CompletionContract => {
  const completion = options.completion && "tool" in options.completion ? options.completion : undefined
  return completion
    ? {
        kind: "tool",
        tool: completion.tool,
        explorationSteps: options.budget.maxSteps === undefined ? 7 : Math.max(0, options.budget.maxSteps - 1),
        ...(completion.when && {
          isComplete: (result): result is Extract<typeof result, { ok: true }> =>
            result.ok && completion.when!(result.value),
        }),
        ...(completion.also && {
          also: { tool: completion.also.tool, ...(completion.also.when && { when: completion.also.when }) },
        }),
      }
    : { kind: "text" }
}

export const agentTools = (tools: ToolLoopOptions["tools"]): Readonly<Record<string, AgentTool>> =>
  Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.probe !== undefined && { probe: tool.probe }),
        ...(tool.timeoutMs !== undefined && { timeoutMs: tool.timeoutMs }),
        execute: (input: unknown, context: Parameters<typeof tool.execute>[1]) => tool.execute(input, context),
      },
    ]),
  )

export const observedStep = (
  onSend: (step: number, sent: CompiledCache) => void,
  maxSteps?: number,
): typeof providerStep => {
  let sentEnd = -1
  return (request, signal) => {
    const messages = [...request.messages]
    if (sentEnd >= 0 && messages[sentEnd])
      messages[sentEnd] = zoned(messages[sentEnd], zoneOf(messages[sentEnd]) ?? "prefix")
    if (request.step < (maxSteps ?? Number.POSITIVE_INFINITY) - 1 && messages.length) {
      const last = messages.length - 1
      messages[last] = zoned(messages[last], zoneOf(messages[last]) ?? "prefix")
    }
    if (sentEnd < 0) sentEnd = messages.length - 1
    return providerStep(
      {
        ...request,
        messages,
        snapshot: {
          ...request.snapshot,
          call: { ...request.snapshot.call, onSend: (sent) => onSend(request.step, sent) },
        },
      },
      signal,
    )
  }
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
      replayed: false,
      ms: Date.now() - (toolStarted.get(event.toolCallId) ?? Date.now()),
    }
    const index = step.calls.findIndex((item) => item.toolCallId === event.toolCallId)
    if (index < 0) step.calls.push(completed)
    else step.calls[index] = completed
  }
}
