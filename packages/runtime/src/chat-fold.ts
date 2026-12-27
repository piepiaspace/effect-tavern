// A chat run as data (#352): the pure fold of a run's events into the turn in flight, which is at once what a late
// reader attaches to (`ChatRunView`), what a live client draws from the same frames, and, settled, the steps the node
// keeps; and a tool's output in the one bounded form it is kept in and sent back to the model in, by the steps after it
// in the run and by every later turn (switching branches never runs a tool again: its fact is on the node). Browser-safe.
import { traceUsage } from "@effect-tavern/provider/src/fault.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import type { Schema } from "effect"
import {
  EXCERPT_HEAD_CHARS,
  EXCERPT_TAIL_CHARS,
  INLINE_TOOL_RESULT_BYTES,
  type ChatStepFact,
  type ChatStepPart,
  type ChatToolCallFact,
  type ToolOutputPayload,
} from "./chat.ts"
import type { ChatLivePart, ChatLiveStep, ChatLiveToolCall, ChatRunView, ChatStreamEvent } from "./chat-protocol.ts"
import { hashUtf8, type ObjectId } from "./storage.ts"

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

// ───────── Tool outputs, kept and sent back ─────────

/** Where an output too large to keep inline goes whole, by its content hash (the store's blob CAS, filed with the node
 *  that names it: its `tool_ref`). */
export interface BlobSink {
  readonly put: (hash: ObjectId, text: string) => void
}

const lone = /\p{Surrogate}/gu
/** Text a content hash can name: an unpaired surrogate (no UTF-8 has one) as U+FFFD. */
export const wellFormed = (s: string): string => s.replace(lone, "\uFFFD")
/** The first `n` characters, aligned to a line boundary in the second half when present and never splitting a surrogate pair. */
export const alignedHeadEnd = (text: string, limit: number): number => {
  let end = Math.min(limit, text.length)
  if (end < text.length) {
    const lineEnd = text.lastIndexOf("\n", end)
    if (lineEnd > Math.floor(end / 2)) end = lineEnd
    if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
  }
  return end
}

/** The last `keep` characters, aligned to a line boundary in the first half when present and never splitting a surrogate pair. */
export const alignedTailStart = (text: string, keep: number): number => {
  let start = Math.max(0, text.length - keep)
  if (start > 0) {
    const lineStart = text.indexOf("\n", start)
    if (lineStart >= 0 && lineStart < start + Math.floor(keep / 2)) start = lineStart + 1
    if (start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++
  }
  return start
}

/** The first `n` characters, a surrogate pair never split. */
export const head = (s: string, n: number) =>
  /[\uD800-\uDBFF]/.test(s[n - 1] ?? "") ? s.slice(0, n - 1) : s.slice(0, n)

/** A tool's output as it is kept: inline up to `INLINE_TOOL_RESULT_BYTES` of UTF-8 (a string as itself, any other value
 *  as indented JSON), else whole in the blob sink and, on the node, its line/code-point-aligned head and tail with its
 *  size and hash. */
export const trimToolOutput = (value: Schema.Json, sink: BlobSink): ToolOutputPayload => {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  const text = wellFormed(raw)
  const byteLength = utf8ToBytes(text).length
  if (byteLength <= INLINE_TOOL_RESULT_BYTES) return { storage: "inline", value }
  const hash = hashUtf8(text)
  sink.put(hash, text)
  return {
    storage: "blob",
    hash,
    byteLength,
    totalLines: text.split("\n").length,
    head: text.slice(0, alignedHeadEnd(text, EXCERPT_HEAD_CHARS)),
    tail: text.slice(alignedTailStart(text, EXCERPT_TAIL_CHARS)),
  }
}

/** The conversation's own tool that pages a kept-apart output back by its hash (chat-tools.ts). */
export const READ_OUTPUT = "read_output"

/** A tool's output as the model reads it: an inline value as itself; a kept-apart one as its head and tail around a line
 *  that says what was left out, where it is kept, and how to read it (`READ_OUTPUT`). */
export const outputForModel = (out: ToolOutputPayload): Schema.Json =>
  out.storage === "inline"
    ? out.value
    : `[output of ${out.byteLength} bytes in ${out.totalLines} lines, kept whole as blob ${out.hash}; ${READ_OUTPUT} pages ` +
      `it back by that hash; its first ${out.head.length} and last ${out.tail.length} characters follow${
        out.summary ? `. ${out.summary}` : ""
      }]\n${out.head}\n[… the middle left out …]\n${out.tail}`

/** A settled call's result as the loop answered it, rebuilt from its fact: a later turn sends the past's results in the
 *  same bytes (provider tool-result.ts `toolResultOutput`), so a cached prefix holds across turns. */
export const resultOfFact = (call: ChatToolCallFact): ToolResult =>
  call.status === "completed"
    ? { ok: true, value: call.output ? outputForModel(call.output) : null }
    : { ok: false, ...(call.error ?? UNRUN) }
