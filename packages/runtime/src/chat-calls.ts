// Keep the in-flight request from step-start, even when a network failure prevents step-end.
// Filing a step flushes its messages to storage. Only its bill is needed to settle the turn.
import { type ModelError, readFault } from "@effect-tavern/provider/src/fault.ts"
import type { CacheTtl } from "@effect-tavern/provider/src/cache.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { breakpointed, stripOmittedRawText, stripTraceRawText } from "./capabilities/prompt-parts.ts"
import { messageSourceOf } from "./agent-core/provenance.ts"
import { traceForMessage } from "./document-builder.ts"
import type { MessageTrace, OmittedItem, SourceRef, Span } from "./trace.ts"
import type { WindowView } from "./budget.ts"
import type { ChatObservationSummary } from "./chat-request.ts"
import type { NodeId } from "./ids.ts"
import { chatStats } from "./chat.ts"
import type { ChatCall } from "./session.ts"

export const trackChatCalls = (
  model: string,
  {
    window,
    omitted,
    observations,
  }: {
    readonly window: WindowView
    readonly omitted?: readonly OmittedItem[]
    readonly observations?: ChatObservationSummary
  },
  file: (call: ChatCall) => void,
  traces?: (messages: readonly Message[]) => readonly MessageTrace[],
) => {
  const totals: Pick<ChatCall, "ms" | "usage">[] = []
  let open: (Pick<ChatCall, "step" | "at" | "msgs"> & { trace?: readonly MessageTrace[] }) | undefined
  const record = (call: Pick<ChatCall, "out" | "usage" | "ms" | "fault" | "finishReason">) => {
    if (!open) return
    totals.push({ ms: call.ms, usage: call.usage })
    file({
      kind: "call",
      phase: "chat",
      ...(model && { model }),
      ...(open.step === 0 && {
        window,
        ...(omitted?.length && { omitted: stripOmittedRawText(omitted) }),
        ...(observations && { observations }),
      }),
      ...open,
      ...call,
    })
    open = undefined
  }
  return {
    start: (step: number, messages: readonly Message[]) => {
      open = {
        step,
        msgs: messages,
        at: Date.now(),
        ...(traces && { trace: traceForStorage(traces(messages)) }),
      }
    },
    sent: (step: number, messages: ChatCall["msgs"], breakpoints?: ReadonlyMap<number, CacheTtl>) => {
      if (open?.step === step)
        open = {
          ...open,
          msgs: messages,
          ...(open.trace && breakpoints && { trace: breakpointed(open.trace, breakpoints) }),
        }
    },
    end: (
      call: { step: number; response: Message[]; usage: Usage; finishReason: string; ms: number },
      node: NodeId,
    ) => {
      const { step, response, usage, finishReason, ms } = call
      record({ out: response, usage, finishReason, ms })
      return { kind: "step-end" as const, node, step, usage, finishReason, ms }
    },
    settle: (error: ModelError | undefined, partial: () => string) => {
      if (open) {
        const text = error ? undefined : partial()
        record({
          out: error ? error.partial : { status: "cancelled", ...(text && { text }) },
          usage: error?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          ms: Date.now() - open.at,
          ...(error && { fault: readFault(error) }),
        })
      }
      return chatStats(totals)
    },
  }
}

const toolResultLabel = (message: Message): string => {
  if (message.role !== "tool" || !Array.isArray(message.content)) return "Tool result"
  const names: string[] = []
  for (const part of message.content) {
    if (part && typeof part === "object" && "toolName" in part && typeof part.toolName === "string" && part.toolName) {
      if (!names.includes(part.toolName)) names.push(part.toolName)
    }
  }
  return names.length ? names.join(", ") : "Tool result"
}

/** Keep the compiled document trace and attach exact `SourceRef` provenance for every message AgentCore appends. */
export const traceChatMessages = (
  baseMessages: readonly Message[],
  baseTraces: readonly MessageTrace[],
  messages: readonly Message[],
): readonly MessageTrace[] =>
  messages.map((message, index) => {
    const original = baseTraces[index]
    if (index < baseMessages.length && original) return traceForMessage(original, message, index)
    const tagged = messageSourceOf(message)
    const source: SourceRef =
      tagged ??
      (message.role === "tool"
        ? { kind: "runtime", path: "agent.toolResult", label: toolResultLabel(message) }
        : message.role === "assistant"
          ? { kind: "runtime", path: "agent.assistant", label: "Assistant step" }
          : { kind: "runtime", path: "agent.step", label: "Agent step" })
    const chars = typeof message.content === "string" ? message.content.length : 0
    const spanKind = message.role === "tool" ? "context" : "turn"
    const spans: readonly Span[] = chars > 0 ? [{ start: 0, end: chars, kind: spanKind, source }] : []
    return traceForMessage(
      {
        index,
        zone: "turn",
        subzone: spanKind,
        role: message.role,
        contentKind: typeof message.content === "string" ? "text" : "parts",
        chars,
        source,
        spans,
      },
      message,
      index,
    )
  })

const traceForStorage = (traces: readonly MessageTrace[]) => stripTraceRawText(traces)
