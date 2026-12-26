// Keep the in-flight request from step-start, even when a network failure prevents step-end.
// Filing a step flushes its messages to storage. Only its bill is needed to settle the turn.
import { type ModelError, readFault } from "@effect-tavern/provider/src/fault.ts"
import type { ToolLoopEvent } from "@effect-tavern/provider/src/tool-events.ts"
import type { WindowView } from "./budget.ts"
import type { NodeId } from "./ids.ts"
import { chatStats } from "./chat.ts"
import type { ChatCall } from "./session.ts"

export const trackChatCalls = (model: string, window: WindowView, file: (call: ChatCall) => void) => {
  const totals: Pick<ChatCall, "ms" | "usage">[] = []
  let open: Pick<ChatCall, "step" | "at" | "msgs"> | undefined
  const record = (call: Pick<ChatCall, "out" | "usage" | "ms" | "fault" | "finishReason">) => {
    if (!open) return
    totals.push({ ms: call.ms, usage: call.usage })
    file({
      kind: "call",
      phase: "chat",
      ...(model && { model }),
      ...(open.step === 0 && { window }),
      ...open,
      ...call,
    })
    open = undefined
  }
  return {
    start: ({ step, messages }: Extract<ToolLoopEvent, { kind: "step-start" }>) => {
      open = { step, msgs: messages, at: Date.now() }
    },
    sent: (step: number, messages: ChatCall["msgs"]) => {
      if (open?.step === step) open = { ...open, msgs: messages }
    },
    end: ({ call, step }: Extract<ToolLoopEvent, { kind: "step-end" }>, node: NodeId) => {
      const { response, usage, finishReason, ms } = call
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
