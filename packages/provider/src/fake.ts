// A scripted model for self-checks: the same `Model` the session calls, answered by a function of the request.
// Lives here so the runtime's checks need no ai-sdk import of their own.
import { simulateReadableStream, type FinishReason } from "ai"
import { MockLanguageModelV4 } from "ai/test"
import type { Model } from "./call.ts"
import type { Format } from "./url.ts"

export type FakeCall = Parameters<MockLanguageModelV4["doGenerate"]>[0]
export type FakeMessage = FakeCall["prompt"][number]
/** A provider's whole answer to a request, as `doGenerate` returns it. */
export type FakeResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>
type Content = FakeResult["content"][number]
type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never

export const fakeText = (m: FakeMessage): string =>
  typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join("")

const tokens = (u: FakeReply["usage"]): FakeResult["usage"] => {
  const cacheRead = u?.cacheRead ?? 0
  const cacheWrite = u?.cacheWrite ?? 0
  const input = u?.input ?? 0
  const reasoning = u?.reasoning ?? 0
  const output = u?.output ?? 0
  return {
    inputTokens: { total: input + cacheRead + cacheWrite, noCache: input, cacheRead, cacheWrite },
    outputTokens: { total: output, text: output - reasoning, reasoning },
  }
}
const finish = (r: FakeReply) =>
  ({
    unified: r.finishReason ?? (r.cut ? "length" : r.toolCalls?.length ? "tool-calls" : "stop"),
    raw: r.rawFinishReason,
  }) as const

/** `reply` sees the provider-side request: `prompt` (messages, with any cache breakpoint a request compiled), `tools`,
 *  `responseFormat.name` (the `name` passed to `object`). A streamed request gets the same answer in eight-character
 *  deltas, `delay` milliseconds apart when set: reasoning, then text, then each tool call, its arguments streamed. */
export interface FakeReply {
  /** Beside tool calls, sent only when not empty. */
  text: string
  reasoning?: string
  reasoningMetadata?: Record<string, Record<string, string>>
  cut?: boolean
  /** A driver returning complete tool calls without argument deltas. */
  bufferedTools?: boolean
  delay?: number
  finishReason?: FinishReason
  rawFinishReason?: string
  /** What the request is billed; `input` is the part not read from or written to a cache. Zero when unset. */
  usage?: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number }
  toolCalls?: readonly {
    name: string
    input: unknown
    /** Raw JSON text to emit instead of `JSON.stringify(input)` (e.g. truncated mid-string JSON). */
    rawInput?: string
    /** Skip `tool-input-end` and `tool-call` in `doStream` to simulate a stream cut before closing the call. */
    unclosed?: boolean
    id?: string
  }[]
}

const pieces = (s: string) => s.match(/[^]{1,8}/g) ?? []

/** A whole answer as a provider streams it: each part opened, its text or arguments in eight-character deltas, closed;
 *  then the finish with the answer's usage. `unclosed`: tool call ids whose arguments never close. */
export const streamOf = (
  result: FakeResult,
  options: { bufferedTools?: boolean; delay?: number; unclosed?: ReadonlySet<string> } = {},
) => ({
  stream: simulateReadableStream<StreamPart>({
    chunkDelayInMs: options.delay ?? null,
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      ...result.content.flatMap((p: Content, i): StreamPart[] => {
        if (p.type === "reasoning") {
          const id = i === 0 ? "r0" : `r${i}`
          const meta = p.providerMetadata && { providerMetadata: p.providerMetadata }
          return [
            { type: "reasoning-start" as const, id, ...meta },
            ...pieces(p.text).map((delta) => ({ type: "reasoning-delta" as const, id, delta, ...meta })),
            { type: "reasoning-end" as const, id },
          ]
        }
        if (p.type === "text") {
          const id = result.content.findIndex((c) => c.type === "text") === i ? "0" : `t${i}`
          return [
            { type: "text-start" as const, id },
            ...pieces(p.text).map((delta) => ({ type: "text-delta" as const, id, delta })),
            { type: "text-end" as const, id },
          ]
        }
        if (p.type === "tool-call") {
          if (options.bufferedTools) return [p]
          const id = p.toolCallId
          return [
            { type: "tool-input-start" as const, id, toolName: p.toolName },
            ...pieces(p.input).map((delta) => ({ type: "tool-input-delta" as const, id, delta })),
            ...(options.unclosed?.has(id) ? [] : [{ type: "tool-input-end" as const, id }, p]),
          ]
        }
        return [p]
      }),
      { type: "finish" as const, finishReason: result.finishReason, usage: result.usage },
    ],
  }),
})

const answer = (r: FakeReply): FakeResult & { unclosed: Set<string> } => {
  const unclosed = new Set<string>()
  const reasoning: Content[] =
    r.reasoning !== undefined
      ? [
          {
            type: "reasoning",
            text: r.reasoning,
            ...(r.reasoningMetadata && { providerMetadata: r.reasoningMetadata }),
          },
        ]
      : []
  const calls: Content[] = (r.toolCalls ?? []).map((c, i) => {
    const toolCallId = c.id ?? `call_${crypto.randomUUID()}_${i}`
    if (c.unclosed) unclosed.add(toolCallId)
    return { type: "tool-call", toolCallId, toolName: c.name, input: c.rawInput ?? JSON.stringify(c.input) }
  })
  const silent = (r.finishReason === "content-filter" && r.text === "") || (calls.length > 0 && r.text === "")
  const text: Content[] = silent ? [] : [{ type: "text", text: r.text }]
  return {
    content: [...reasoning, ...text, ...calls],
    finishReason: finish(r),
    usage: tokens(r.usage),
    warnings: [],
    unclosed,
  }
}

/** `format`: the wire the model stands for (openai-compatible by default); an `anthropic` fake has the cache breakpoints
 *  a request compiles in what `reply` sees. */
export const fake = (
  reply: (o: FakeCall) => FakeReply | Promise<FakeReply>,
  options: { format?: Format } = {},
): Model => ({
  format: options.format ?? "openai-compatible",
  prefill: false, // as on current Claude; a test that continues a cut prose sets it
  model: new MockLanguageModelV4({
    doGenerate: async (o) => {
      const r = await reply(o)
      if (r.delay) await new Promise((f) => setTimeout(f, r.delay)) // a slow answer waits once; the stream waits per chunk
      const { unclosed: _, ...result } = answer(r)
      return result
    },
    doStream: async (o) => {
      const r = await reply(o)
      const { unclosed, ...result } = answer(r)
      return streamOf(result, {
        ...(r.bufferedTools && { bufferedTools: true }),
        ...(r.delay && { delay: r.delay }),
        unclosed,
      })
    },
  }),
})
