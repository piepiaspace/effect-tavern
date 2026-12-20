// A chat run as data (#352): the pure fold of a run's events into the turn in flight, which is at once what a late
// reader attaches to (`ChatRunView`), what a live client draws from the same frames, and, settled, the steps the node
// keeps; and a tool's output in the one bounded form it is kept in and sent back to the model in, by the steps after it
// in the run and by every later turn (switching branches never runs a tool again: its fact is on the node). Browser-safe.
import type { Message } from "@effect-tavern/provider/src/call.ts"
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
import type {
  ChatLivePart,
  ChatLiveStep,
  ChatLiveToolCall,
  ChatRunView,
  ChatStreamEvent,
  ChatStreamPart,
} from "./chat-protocol.ts"
import { hashUtf8, type ObjectId } from "./storage.ts"

// ───────── The fold ─────────

/** A run before its node is written: nothing to draw yet. */
export const chatRunStart: ChatRunView = { turn: null }

type Text = Extract<ChatLivePart, { type: "text" }>
type Reasoning = Extract<ChatLivePart, { type: "reasoning" }>
type ToolPart = Extract<ChatLivePart, { type: "tool-call" }>

/** A streamed piece into its step: a start opens a part under its stream id, a delta grows the newest part of that id,
 *  and a reasoning part keeps the last provider metadata written to it. */
const foldPart = (step: ChatLiveStep, p: ChatStreamPart): ChatLiveStep => {
  const parts = [...step.parts]
  const kind = p.type.startsWith("text") ? "text" : "reasoning"
  const i = parts.findLastIndex((q) => q.type === kind && q.id === p.id)
  const meta = "providerMetadata" in p && p.providerMetadata ? { providerOptions: p.providerMetadata } : {}
  if (p.type === "text-start" || p.type === "reasoning-start" || i < 0) {
    if (p.type === "text-end" || p.type === "reasoning-end") return step
    const text = "text" in p ? p.text : ""
    parts.push(kind === "text" ? { type: "text", text, id: p.id } : { type: "reasoning", text, id: p.id, ...meta })
    return { parts }
  }
  const was = parts[i] as Text | Reasoning
  parts[i] = { ...was, ...("text" in p && { text: was.text + p.text }), ...(was.type === "reasoning" && meta) }
  return { parts }
}

const withStep = (steps: readonly ChatLiveStep[], step: number, f: (s: ChatLiveStep) => ChatLiveStep) => {
  const out = [...steps]
  while (out.length <= step) out.push({ parts: [] })
  out[step] = f(out[step])
  return out
}
const withCall = (s: ChatLiveStep, call: ChatLiveToolCall) => {
  const i = s.parts.findIndex((p) => p.type === "tool-call" && p.call.toolCallId === call.toolCallId)
  const part: ToolPart = { type: "tool-call", call }
  return { parts: i < 0 ? [...s.parts, part] : s.parts.map((p, k) => (k === i ? part : p)) }
}

/** The run after one event. A node written takes the run's place when it is the run's (pending, or the run's own node
 *  settled); a dropped run's node leaves it; every other event moves the turn in flight. */
export const foldChatRun = (run: ChatRunView, e: ChatStreamEvent): ChatRunView => {
  const turn = run.turn
  if (e.kind === "settings") return run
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
    case "part":
      return steps((s) => foldPart(s, e.part))
    case "tool-start":
      return steps((s) =>
        withCall(s, {
          toolCallId: e.toolCallId,
          name: e.name,
          input: e.input,
          status: "running",
        }),
      )
    case "tool-end":
      return steps((s) => withCall(s, e.call))
  }
}

/** The steps a node keeps of a run: stream ids gone, empty text gone (reasoning stays while it carries metadata: a
 *  redacted block has no text), a call still running `aborted` (the run ended over it), an empty
 *  step gone. */
export const settleSteps = (steps: readonly ChatLiveStep[]): ChatStepFact[] =>
  steps.flatMap((s) => {
    const parts = s.parts.flatMap((p): ChatStepPart[] => {
      if (p.type === "tool-call") {
        const { status, ...call } = p.call
        return [
          {
            type: "tool-call",
            call: { ...call, status: status === "running" ? "aborted" : status },
          },
        ]
      }
      if (p.type === "text") return p.text ? [{ type: "text", text: p.text }] : []
      const { id: _, ...reasoning } = p
      return p.text || p.providerOptions ? [reasoning] : []
    })
    return parts.length ? [{ parts }] : []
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
/** The first `n` characters, a surrogate pair never split. */
export const head = (s: string, n: number) =>
  /[\uD800-\uDBFF]/.test(s[n - 1] ?? "") ? s.slice(0, n - 1) : s.slice(0, n)
/** The last `n` characters, a surrogate pair never split. */
const tail = (s: string, n: number) => {
  const from = Math.max(0, s.length - n)
  return /[\uDC00-\uDFFF]/.test(s[from] ?? "") ? s.slice(from + 1) : s.slice(from)
}

/** A tool's output as it is kept: inline up to `INLINE_TOOL_RESULT_BYTES` of UTF-8 (a string as itself, any other value
 *  as indented JSON), else whole in the blob sink and, on the node, its head and tail with its size and hash. */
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
    head: head(text, EXCERPT_HEAD_CHARS),
    tail: tail(text, EXCERPT_TAIL_CHARS),
  }
}

type ToolResultOutput = Extract<
  Extract<Message, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"]

/** A settled call's result as the model reads it back, the same bytes every time: an inline value as itself, a kept-apart
 *  one as its head and tail around a line that says what was left out and where it is, a call that did not complete as
 *  its status and error. */
export const toolOutputForModel = (call: ChatToolCallFact): ToolResultOutput => {
  if (call.status !== "completed")
    return {
      type: "error-text",
      value: `${call.status}${call.error ? `: ${call.error.code}: ${call.error.message}` : ""}`,
    }
  const out = call.output
  if (!out) return { type: "text", value: "" }
  if (out.storage === "inline")
    return typeof out.value === "string" ? { type: "text", value: out.value } : { type: "json", value: out.value }
  return {
    type: "text",
    value:
      `[output of ${out.byteLength} bytes in ${out.totalLines} lines, kept whole as blob ${out.hash}; its first ` +
      `${out.head.length} and last ${out.tail.length} characters follow${out.summary ? `. ${out.summary}` : ""}]\n` +
      `${out.head}\n[… the middle left out …]\n${out.tail}`,
  }
}
