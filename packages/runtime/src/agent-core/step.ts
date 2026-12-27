import { Effect } from "effect"
import { effectiveOptions, type Message } from "@effect-tavern/provider/src/call.ts"
import { DEFAULT_CHUNK_IDLE_MS, defaultFirstChunkMs } from "@effect-tavern/provider/src/stream-timeout.ts"
import { deliveredStep } from "@effect-tavern/provider/src/tool-deliver.ts"
import { toolResultOutput, type ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { streamStep, type StepToolCall } from "@effect-tavern/provider/src/tool-step.ts"
import { argsFingerprint } from "./checkpoint.ts"
import { makeReadOutputTool } from "./tool-policy.ts"
import { tagMessageSource } from "./provenance.ts"
import type { AgentCheckpoint, AgentRunnerOptions, InvocationSnapshot } from "./types.ts"

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key])
  return value
}

export const freezeSnapshot = (snapshot: InvocationSnapshot, cas?: AgentRunnerOptions["cas"]): InvocationSnapshot => {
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

export const closingMessage = (
  snapshot: InvocationSnapshot,
  reserve: boolean,
  isLastStep: boolean,
): Message | undefined => {
  const contract = snapshot.completion
  if (contract.kind === "tool") {
    if (!reserve) return undefined
    const alsoTool = contract.also?.tool
    const alsoIsProbe = Boolean(alsoTool && snapshot.tools[alsoTool]?.probe)
    const probeOnly = Object.entries(snapshot.tools)
      .filter(([name, tool]) => tool.probe && name !== contract.tool && name !== alsoTool)
      .map(([name]) => name)
    const closingRef = { kind: "harness" as const, builtIn: true, path: "agent.closing", label: "Finalize Reserve" }
    if (probeOnly.length && alsoIsProbe) {
      return tagMessageSource(
        {
          role: "user",
          content: `This is the last step: ${probeOnly.join(", ")} will not run, and ${alsoTool} inspect is closed, since nothing reads a result after it. Call ${contract.tool} or commit via ${alsoTool} with your final result.`,
        },
        closingRef,
      )
    }
    if (alsoIsProbe) {
      return tagMessageSource(
        {
          role: "user",
          content: `This is the last step (Finalize Reserve): ${alsoTool} inspect is closed, since nothing reads a result after it. Call ${contract.tool} or return a commit via ${alsoTool} with your final result.`,
        },
        closingRef,
      )
    }
    if (probeOnly.length) {
      return tagMessageSource(
        {
          role: "user",
          content: `This is the last step: ${probeOnly.join(", ")} will not run, since nothing reads a result after it. Call ${contract.tool} with your final result.`,
        },
        closingRef,
      )
    }
    return tagMessageSource(
      {
        role: "user",
        content:
          "Finalize now. This is the reserved final step. Do not call probes or inspection tools. Call the completion tool or the stage will fail.",
      },
      closingRef,
    )
  }
  if (!isLastStep) return undefined
  const probes = Object.entries(snapshot.tools)
    .filter(([, tool]) => tool.probe)
    .map(([name]) => name)
  if (!probes.length) return undefined
  return tagMessageSource(
    {
      role: "user",
      content: `This is the last step: ${probes.join(", ")} will not run, since nothing reads a result after it. Answer in text.`,
    },
    { kind: "harness", builtIn: true, path: "agent.closing", label: "Final step" },
  )
}

export const appendToolResult = (messages: Message[], call: StepToolCall, result: ToolResult) => {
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

export const findCompletion = (slots: AgentCheckpoint["slots"], contract: InvocationSnapshot["completion"]) =>
  contract.kind === "tool"
    ? slots.find((slot) => {
        if (slot.state !== "completed" || !slot.result.ok) return false
        if (slot.name === contract.tool && (contract.isComplete?.(slot.result) ?? true)) return true
        return slot.name === contract.also?.tool && (contract.also.when?.(slot.result.value) ?? true)
      })
    : undefined

export const validateCheckpointSlots = (saved: AgentCheckpoint): Effect.Effect<void, string> =>
  Effect.suspend(() => {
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
    for (const slot of saved.slots) {
      const frozenCall = returnedCalls.find((call) => call.toolCallId === slot.toolCallId)
      const duplicate = seen.has(slot.toolCallId)
      seen.add(slot.toolCallId)
      const valid =
        !duplicate &&
        argsFingerprint(slot.input) === slot.argsFingerprint &&
        frozenCall !== undefined &&
        frozenCall.toolName === slot.name &&
        argsFingerprint(frozenCall.input) === slot.argsFingerprint
      if (!valid) return Effect.fail(`checkpoint tool call ${slot.toolCallId} does not match its sealed response`)
    }
    if (seen.size !== returnedCalls.length) {
      return Effect.fail("checkpoint slots do not cover every sealed tool call")
    }
    return Effect.void
  })

/** Bind the provider's pure single-step wire driver (or hat delivery step) to the frozen invocation. */
export const providerStep: AgentRunnerOptions["step"] = (request, signal) => {
  const eff = effectiveOptions(request.snapshot.model, request.snapshot.call)
  const call = {
    ...request.snapshot.call,
    name: request.snapshot.call.name ?? request.snapshot.task,
    ...(request.snapshot.call.deliver !== "tool" && { toolChoice: "auto" as const }),
    ...(request.snapshot.cacheKey.maxOutputTokens !== undefined && {
      maxOutputTokens: request.snapshot.cacheKey.maxOutputTokens,
    }),
    ...(request.snapshot.cacheKey.effort !== undefined && { effort: request.snapshot.cacheKey.effort as never }),
    timeout: {
      firstChunkMs: request.timeout?.firstChunkMs ?? defaultFirstChunkMs(eff.effort),
      chunkIdleMs: request.timeout?.chunkIdleMs ?? DEFAULT_CHUNK_IDLE_MS,
    },
  }
  if (call.deliver === "tool") {
    return deliveredStep(request.snapshot.model, request.step, request.messages, call, () => {}, request.emit, signal)
  }
  return streamStep(
    {
      model: request.snapshot.model,
      step: request.step,
      messages: [...request.messages],
      tools: request.snapshot.tools as never,
      call,
      timeout: call.timeout,
      sessionId: request.sessionId,
    },
    request.emit,
    signal,
  )
}
