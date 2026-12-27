// One pure stateless model step, streamed: its text and reasoning told as they arrive, each tool call told when it
// opens and again when its arguments are whole, and what the request came to once it ends. A stop aborts the request
// and the drain runs on to ai-sdk's `abort` part (drain.ts); what had streamed by then is the step's reply.
import { streamText, type AssistantModelMessage, type ToolSet } from "ai"
import { Effect } from "effect"
import { cacheFor } from "./cache.ts"
import {
  effectiveOptions,
  settings,
  wireForModel,
  observedError,
  replyText,
  usage,
  type CallOptions,
  type Message,
  type Model,
  type Part,
} from "./call.ts"
import { drain } from "./drain.ts"
import { modelError, type ModelError, type Usage, readFault } from "./fault.ts"
import { DEFAULT_CHUNK_IDLE_MS, defaultFirstChunkMs, makeClockWatchdog, type StreamTimeout } from "./stream-timeout.ts"
import type { LoopTool } from "./tools.ts"
import { promptCacheKey, safeId } from "./transform.ts"

export type ProviderOptions = Record<string, Record<string, unknown>>
/** What a step tells while it streams. `part`: the part's place in the step's reply, counted over text, reasoning and
 *  tool calls in the order they open; a part is told only once it has something to show. */
export type StepEvent =
  | { readonly kind: "text"; readonly step: number; readonly part: number; readonly text: string }
  /** `providerOptions`: the part's whole metadata so far (a signature, a Gemini thoughtSignature), whenever it changes. */
  | {
      readonly kind: "reasoning"
      readonly step: number
      readonly part: number
      readonly text: string
      /** How long the part has been thinking so far. */
      readonly ms?: number
      readonly providerOptions?: ProviderOptions
    }
  /** The model opened a call; its arguments are still streaming. */
  | {
      readonly kind: "tool-input"
      readonly step: number
      readonly part: number
      readonly toolCallId: string
      readonly name: string
    }
  | {
      readonly kind: "tool-input-delta"
      readonly step: number
      readonly part: number
      readonly toolCallId: string
      readonly delta: string
    }
  /** The call's arguments are whole (as parsed; an invalid call is answered by the loop, not run). */
  | {
      readonly kind: "tool-call"
      readonly step: number
      readonly part: number
      readonly toolCallId: string
      readonly name: string
      readonly input: unknown
    }

export interface StepRequest {
  readonly model: Model
  readonly step: number
  readonly messages: readonly Message[]
  readonly tools: Readonly<Record<string, LoopTool>>
  /** AgentCore freezes these across steps. */
  readonly call: CallOptions
  readonly timeout?: StreamTimeout
  readonly sessionId?: string
}

export type StepToolCall = {
  readonly toolCallId: string
  readonly toolName: string
  readonly input: unknown
  readonly invalid?: boolean | undefined
  readonly error?: unknown
  readonly providerExecuted?: boolean | undefined
}
export interface Streamed {
  /** The run's stop cut the request: `response` is what had streamed, `toolCalls` is empty, and the usage, which the provider never reported, counts zero. */
  readonly stopped: boolean
  readonly response: Message[]
  readonly toolCalls: readonly StepToolCall[]
  readonly finishReason: string
  readonly rawFinishReason?: string | undefined
  readonly usage: Usage
  readonly text: string
}
export type StepResult = Streamed

export type Live =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; providerOptions?: ProviderOptions }
  | { type: "tool-call"; toolCallId: string; toolName: string; input?: unknown }

/** Keep timing in live events. Only the original signed content travels back to the model. */
export const trackReasoning = (step: number, parts: Live[], at: Map<string, number>, emit: (e: StepEvent) => void) => {
  const thinking = new Map<string, number>()
  return (id: string, text: string, meta: ProviderOptions | undefined, ended = false) => {
    const now = performance.now()
    const start = thinking.get(id) ?? now
    if (ended) thinking.delete(id)
    else thinking.set(id, start)
    if (text === "" && !meta && !(ended && at.has(id))) return
    let i = at.get(id)
    if (i === undefined) {
      i = parts.push({ type: "reasoning", text: "" }) - 1
      at.set(id, i)
    }
    const p = parts[i] as Extract<Live, { type: "reasoning" }>
    p.text += text
    if (meta) p.providerOptions = { ...p.providerOptions, ...meta }
    emit({
      kind: "reasoning",
      step,
      part: i,
      text,
      ms: now - start,
      ...(meta && { providerOptions: p.providerOptions }),
    })
  }
}

type AssistantPart = Exclude<AssistantModelMessage["content"], string>[number]
export const ZERO: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** The assistant message of what streamed before a stop: empty text, and a call whose arguments never closed, left out. */
export const cut = (parts: readonly Live[]): Message[] => {
  const content: AssistantPart[] = []
  for (const p of parts) {
    if (p.type === "tool-call") {
      if (p.input !== undefined)
        content.push({ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: p.input })
    } else if (p.type === "text") {
      if (p.text !== "") content.push({ type: "text", text: p.text })
    } else if (p.text !== "" || p.providerOptions)
      content.push({
        type: "reasoning",
        text: p.text,
        ...(p.providerOptions && { providerOptions: p.providerOptions as never }),
      })
  }
  return content.length ? [{ role: "assistant", content }] : []
}

/** One request, streamed under `halt` (the run's stop) and the effect's own interruption, either of which aborts it. */
interface PreparedStepRequest {
  readonly model: Model
  readonly step: number
  readonly messages: Message[]
  readonly tools: ToolSet | undefined
  readonly call: Record<string, unknown>
  readonly timeout?: StepRequest["timeout"]
}

/** A reply's calls under the ids the harness knows them by: a relay's may be none its own vendor would take back. */
const renamed = (messages: readonly Message[], idOf: (id: string) => string): Message[] =>
  messages.map((m) =>
    m.role !== "assistant" || typeof m.content === "string"
      ? m
      : { ...m, content: m.content.map((p) => ("toolCallId" in p ? { ...p, toolCallId: idOf(p.toolCallId) } : p)) },
  )

const streamStepOnce = (
  request: PreparedStepRequest,
  emit: (event: StepEvent) => void,
  halt: AbortSignal,
): Effect.Effect<Streamed, ModelError> =>
  Effect.flatMap(makeClockWatchdog(), (watchdog) =>
    Effect.tryPromise({
      try: async (interrupt): Promise<Streamed> => {
        const { model, step } = request
        const ac = new AbortController()
        const abort = () => ac.abort()
        interrupt.addEventListener("abort", abort, { once: true })
        halt.addEventListener("abort", abort, { once: true })
        if (halt.aborted) ac.abort()
        const parts: Live[] = []
        const at = new Map<string, number>() // stream block id → part
        const idOf = (id: string) => (model.format ? safeId(id, model.format) : id)
        let partial = ""
        let aborted = false
        let timeoutFailure: Error | undefined
        const arm = (ms: number | undefined, label: string) => {
          watchdog.arm(ms, () => {
            timeoutFailure = new Error(`model stream ${label} timeout after ${ms}ms`)
            ac.abort()
          })
        }
        arm(request.timeout?.firstChunkMs, "first chunk")
        const stopped = (): Streamed => {
          model.exchange?.finish(partial)
          return {
            stopped: true,
            response: cut(parts),
            toolCalls: [],
            finishReason: "stopped",
            usage: ZERO,
            text: partial,
          }
        }
        const open = (id: string, part: Live): number => {
          const i = parts.push(part) - 1
          at.set(id, i)
          return i
        }
        const reasoning = trackReasoning(step, parts, at, emit)
        const r = streamText({
          model: model.model,
          abortSignal: ac.signal,
          // the failure reaches the drain as an error part; ai-sdk's default prints the whole error to the console
          onError: () => {},
          includeRawChunks: !!model.exchange,
          maxRetries: 0, // a retry is an explicit new attempt, never hidden from the budget or the trace
          messages: request.messages,
          ...(request.tools && { tools: request.tools }),
          ...request.call,
          onChunk: ({ chunk }) => {
            if (
              chunk.type !== "text-delta" &&
              chunk.type !== "reasoning-start" &&
              chunk.type !== "reasoning-delta" &&
              chunk.type !== "reasoning-end" &&
              chunk.type !== "tool-input-start" &&
              chunk.type !== "tool-input-delta" &&
              chunk.type !== "tool-input-end" &&
              chunk.type !== "tool-call"
            )
              return
            arm(request.timeout?.chunkIdleMs, "chunk idle")
          },
        })
        let failure: unknown
        try {
          const failed = await drain(r.fullStream as AsyncIterable<Part>, {
            error: (error, raw) => {
              failure = observedError(error, model.exchange, partial, raw)
              return true
            },
            part: (p) => {
              switch (p.type) {
                case "text-delta": {
                  if (p.text === "") return
                  const i = at.get(p.id) ?? open(p.id, { type: "text", text: "" })
                  ;(parts[i] as Extract<Live, { type: "text" }>).text += p.text
                  partial += p.text
                  return emit({ kind: "text", step, part: i, text: p.text })
                }
                case "reasoning-start":
                case "reasoning-end":
                  return reasoning(p.id, "", p.providerMetadata, p.type === "reasoning-end")
                case "reasoning-delta":
                  return reasoning(p.id, p.text, p.providerMetadata)
                case "tool-input-start": {
                  const toolCallId = idOf(p.id)
                  const i = open(p.id, { type: "tool-call", toolCallId, toolName: p.toolName })
                  return emit({ kind: "tool-input", step, part: i, toolCallId, name: p.toolName })
                }
                case "tool-input-delta": {
                  const part = at.get(p.id)
                  if (part === undefined) return
                  return emit({ kind: "tool-input-delta", step, part, toolCallId: idOf(p.id), delta: p.delta })
                }
                case "tool-call": {
                  const known = at.get(p.toolCallId)
                  const toolCallId = idOf(p.toolCallId)
                  const i = known ?? open(p.toolCallId, { type: "tool-call", toolCallId, toolName: p.toolName })
                  if (known === undefined) emit({ kind: "tool-input", step, part: i, toolCallId, name: p.toolName })
                  ;(parts[i] as Extract<Live, { type: "tool-call" }>).input = p.input
                  return emit({ kind: "tool-call", step, part: i, toolCallId, name: p.toolName, input: p.input })
                }
                case "abort":
                  aborted = true
                  return
                default:
                  return
              }
            },
          })
          watchdog.clear()
          if (timeoutFailure) throw timeoutFailure
          if (failed) throw failure
          if (aborted) return stopped()
          const [messages, toolCalls, finishReason, rawFinishReason, used] = await Promise.all([
            r.responseMessages,
            r.toolCalls,
            r.finishReason,
            r.rawFinishReason,
            r.usage,
          ])
          model.exchange?.finish(replyText(messages))
          return {
            stopped: false,
            response: renamed(messages, idOf),
            toolCalls: toolCalls.map((c) => ({ ...c, toolCallId: idOf(c.toolCallId) })),
            finishReason,
            rawFinishReason,
            usage: usage(used),
            text: partial,
          }
        } catch (e) {
          watchdog.clear()
          // a stop wins over whatever the abort it caused surfaced as
          if (halt.aborted) return stopped()
          throw timeoutFailure
            ? observedError(timeoutFailure, model.exchange, partial)
            : (failure ?? observedError(e, model.exchange, partial))
        } finally {
          watchdog.clear()
          interrupt.removeEventListener("abort", abort)
          halt.removeEventListener("abort", abort)
        }
      },
      catch: modelError,
    }),
  )

/** A pure single-model step. One unsupported Anthropic cache-breakpoint 400 retries the identical call with cache off. */
const cacheUnsupported = new WeakSet<Model>()
export const streamStep = (
  request: StepRequest,
  emit: (event: StepEvent) => void,
  halt: AbortSignal,
): Effect.Effect<StepResult, ModelError> =>
  Effect.suspend(() => {
    let hadBreakpoints = false
    const run = (cacheOff: boolean) =>
      Effect.gen(function* () {
        const effective = effectiveOptions(request.model, request.call)
        const declarations = Object.fromEntries(
          Object.entries(request.tools).map(([name, tool]) => [
            name,
            { description: tool.description, inputSchema: tool.inputSchema },
          ]),
        ) as ToolSet
        const sent = yield* cacheFor(request.model, request.messages, effective)
        hadBreakpoints = sent.breakpoints.size > 0
        const compiled = cacheOff
          ? sent.messages.map((message) => {
              if (!message.providerOptions?.anthropic?.cacheControl) return message
              const { cacheControl: _cacheControl, ...anthropic } = message.providerOptions.anthropic
              const providerOptions = { ...message.providerOptions }
              if (Object.keys(anthropic).length) providerOptions.anthropic = anthropic
              else delete providerOptions.anthropic
              return { ...message, providerOptions: Object.keys(providerOptions).length ? providerOptions : undefined }
            })
          : sent.messages
        const messages = yield* Effect.try({
          try: () => wireForModel(request.model, compiled),
          catch: modelError,
        })
        const modelId =
          (typeof request.model.model === "string" ? request.model.model : request.model.model.modelId) || undefined
        const callSettings = settings(request.model.format, effective, modelId, cacheOff || sent.off)
        const callProviderOptions = callSettings.providerOptions as Record<string, Record<string, unknown>> | undefined
        const call = {
          ...callSettings,
          ...(effective.maxOutputTokens !== undefined && { maxOutputTokens: effective.maxOutputTokens }),
          ...(request.model.format === "openai-compatible" && request.sessionId
            ? {
                providerOptions: {
                  ...callProviderOptions,
                  compat: {
                    ...callProviderOptions?.compat,
                    // the driver spreads the options it does not know into the body as they are named
                    prompt_cache_key: promptCacheKey(request.sessionId),
                  },
                },
              }
            : {}),
        }
        const timeout: StreamTimeout = {
          firstChunkMs: request.timeout?.firstChunkMs ?? defaultFirstChunkMs(effective.effort),
          chunkIdleMs: request.timeout?.chunkIdleMs ?? DEFAULT_CHUNK_IDLE_MS,
        }
        return yield* streamStepOnce(
          {
            model: request.model,
            step: request.step,
            messages,
            tools: Object.keys(declarations).length ? declarations : undefined,
            call,
            timeout,
          },
          emit,
          halt,
        ).pipe(Effect.mapError(modelError))
      })
    return run(cacheUnsupported.has(request.model)).pipe(
      Effect.catch((error) => {
        const fallback =
          request.model.format === "anthropic" &&
          hadBreakpoints &&
          readFault(error).reason === "invalid-request" &&
          !halt.aborted
        if (!fallback) return Effect.fail(error)
        cacheUnsupported.add(request.model)
        return run(true)
      }),
    )
  })
