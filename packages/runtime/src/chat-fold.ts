// A chat run as data (#352): the pure fold of a run's events into the turn in flight, which is at once what a late
// reader attaches to (`ChatRunView`), what a live client draws from the same frames, and, settled, the steps the node
// keeps; and a tool's output in the one bounded form it is kept in and sent back to the model in, by the steps after it
// in the run and by every later turn (switching branches never runs a tool again: its fact is on the node). Browser-safe.
import { traceUsage } from "@effect-tavern/provider/src/fault.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { outputForModel } from "./agent-core/tool-output.ts"
export {
  head,
  outputForModel,
  READ_OUTPUT,
  trimToolOutput,
  wellFormed,
  type BlobSink,
} from "./agent-core/tool-output.ts"
import type { ChatStepFact, ChatStepPart, ChatToolCallFact } from "./chat.ts"
import type { ChatLivePart, ChatLiveStep, ChatLiveToolCall, ChatRunView, ChatStreamEvent } from "./chat-protocol.ts"

// ───────── The fold ─────────

/** A run before its node is written: nothing to draw yet. */
export const chatRunStart: ChatRunView = { turn: null }

type Live = ChatLiveStep["parts"][number]
type Text = Extract<ChatLivePart, { type: "text" | "reasoning" }>

const withStep = (steps: readonly ChatLiveStep[], step: number, f: (s: ChatLiveStep) => ChatLiveStep) => {
  const out = [...steps]
  while (out.length <= step) out.push({ parts: [] })
  out[step] = f(out[step])
  return out
}
/** The step with its part at `i` (the loop's numbering: parts open in order, so `i` is at most the next place). */
const atPart = (s: ChatLiveStep, i: number, f: (p: Live | undefined) => Live): ChatLiveStep => {
  const parts = [...s.parts]
  parts[Math.min(i, parts.length)] = f(parts[i])
  return { ...s, parts }
}
/** The step with the call `toolCallId` changed, wherever it stands. */
const atCall = (s: ChatLiveStep, toolCallId: string, f: (c: ChatLiveToolCall) => ChatLiveToolCall): ChatLiveStep => ({
  ...s,
  parts: s.parts.map((p) =>
    p.type === "tool-call" && p.call.toolCallId === toolCallId ? { ...p, call: f(p.call) } : p,
  ),
})
const grown = (was: Live | undefined, type: Text["type"], text: string): Text =>
  was?.type === type ? { ...was, text: was.text + text } : { type, text }

/** The run after one event. A node written takes the run's place when it is the run's (pending, or the run's own node
 *  settled); a dropped run's node leaves it; every other event moves the turn in flight. */
export const foldChatRun = (run: ChatRunView, e: ChatStreamEvent): ChatRunView => {
  const turn = run.turn
  if (e.kind === "change") {
    if (turn && e.dropped?.includes(turn.id)) return chatRunStart
    return e.node && (e.node.status === "pending" || e.node.id === turn?.id) ? { ...run, turn: e.node } : run
  }
  if (!turn || e.node !== turn.id) return run
  const steps = (f: (s: ChatLiveStep) => ChatLiveStep): ChatRunView => ({
    turn: { ...turn, steps: withStep(turn.steps, e.step, f) },
  })
  switch (e.kind) {
    case "step":
      return steps((s) => s)
    case "user-input":
      return steps((s) => ({
        ...s,
        inputs: [...(s.inputs ?? []), { mode: e.mode, input: e.input }],
      }))
    case "step-end": {
      const prev = turn.stats
      const stats = {
        steps: e.step + 1,
        ms: (prev?.ms ?? 0) + e.ms,
        usage: traceUsage([prev ?? {}, e]),
        lastStepInputTokens: e.usage.input,
        waitMs: prev?.waitMs ?? 0,
      }
      return { turn: { ...turn, stats } }
    }
    case "text":
      return steps((s) => atPart(s, e.part, (was) => grown(was, "text", e.text)))
    case "reasoning":
      return steps((s) =>
        atPart(s, e.part, (was) => ({
          ...grown(was, "reasoning", e.text),
          ...(e.ms !== undefined && { ms: e.ms }),
          ...(e.providerOptions && { providerOptions: e.providerOptions }),
        })),
      )
    case "tool-input":
      return steps((s) =>
        atPart(s, e.part, () => ({
          type: "tool-call",
          call: { toolCallId: e.toolCallId, name: e.name, input: null, status: "input" },
        })),
      )
    case "tool-call":
      return steps((s) =>
        atPart(s, e.part, () => ({
          type: "tool-call",
          call: { toolCallId: e.toolCallId, name: e.name, input: e.input, status: "called" },
        })),
      )
    case "tool-start":
      return {
        turn: {
          ...turn,
          status: "pending",
          steps: withStep(turn.steps, e.step, (s) =>
            atCall(s, e.toolCallId, ({ error: _error, ...c }) => ({ ...c, status: "running" })),
          ),
        },
      }
    case "tool-update":
      return steps((s) =>
        atCall(s, e.toolCallId, (c) => ({
          ...c,
          progress: {
            ...c.progress,
            ...(e.label !== undefined && { label: e.label }),
            ...(e.current !== undefined && { current: e.current }),
            ...(e.total !== undefined && { total: e.total }),
            ...(e.deltaText !== undefined && { deltaText: (c.progress?.deltaText ?? "") + e.deltaText }),
          },
        })),
      )
    case "tool-end": {
      const next = steps((s) => atCall(s, e.call.toolCallId, () => e.call))
      if (!turn.stats || !e.call.waitMs) return next
      return { turn: { ...next.turn!, stats: { ...turn.stats, waitMs: (turn.stats.waitMs ?? 0) + e.call.waitMs } } }
    }
  }
}

/** What a call the run ended over says: it never ran. */
const UNRUN = { code: "aborted", message: "the run ended before this call ran" }

/** The steps a node keeps of a run: empty text gone (reasoning stays while it carries metadata: a redacted block has no
 *  text), a call the run ended over `aborted`, an empty step gone. */
export const settleSteps = (steps: readonly ChatLiveStep[], abortedMessage?: string): ChatStepFact[] => {
  const err = abortedMessage ? { code: "aborted", message: abortedMessage } : UNRUN
  return steps.flatMap((s) => {
    const parts = s.parts.flatMap((p): ChatStepPart[] => {
      if (p.type === "tool-call") {
        const { status, progress: _progress, ...call } = p.call
        return [
          {
            type: "tool-call",
            call:
              status === "input" || status === "called" || status === "running" || status === "awaiting_input"
                ? { ...call, status: "aborted", error: err }
                : { ...call, status },
          },
        ]
      }
      if (p.type === "text") return p.text ? [p] : []
      return p.text || p.providerOptions ? [p] : []
    })
    return parts.length || s.inputs?.length ? [{ ...(s.inputs?.length && { inputs: s.inputs }), parts }] : []
  })
}

/** Non-destructive snapshot of a suspended run's steps: completed calls stay completed, waiting calls become
 *  `awaiting_input`, queued calls remain `called` (never pre-corrupted to `aborted`), and live progress is stripped. */
export const suspendSteps = (
  steps: readonly ChatLiveStep[],
  waitingIds: ReadonlySet<string> = new Set(),
): ChatStepFact[] =>
  steps.flatMap((s) => {
    const parts = s.parts.flatMap((p): ChatStepPart[] => {
      if (p.type === "tool-call") {
        const { status, progress: _progress, error: _err, ...rest } = p.call
        if (waitingIds.has(rest.toolCallId)) return [{ type: "tool-call", call: { ...rest, status: "awaiting_input" } }]
        if (status === "input" || status === "called" || status === "running" || status === "awaiting_input")
          return [{ type: "tool-call", call: { ...rest, status: status === "awaiting_input" ? status : "called" } }]
        return [{ type: "tool-call", call: { ...rest, status, ...(_err !== undefined && { error: _err }) } }]
      }
      if (p.type === "text") return p.text ? [p] : []
      return p.text || p.providerOptions ? [p] : []
    })
    return parts.length || s.inputs?.length ? [{ ...(s.inputs?.length && { inputs: s.inputs }), parts }] : []
  })

/** A settled call's result as the loop answered it, rebuilt from its fact: a later turn sends the past's results in the
 *  same bytes (provider tool-result.ts `toolResultOutput`), so a cached prefix holds across turns. */
export const resultOfFact = (call: ChatToolCallFact): ToolResult =>
  call.status === "completed"
    ? { ok: true, value: call.output ? outputForModel(call.output) : null }
    : { ok: false, ...(call.error ?? UNRUN) }
