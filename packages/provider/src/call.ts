// Single model calls as Effects. Interrupting the fiber aborts the HTTP request.
// Structured stages: `object`. Narrate: `text` or `stream`. Native tool stages live in stage.ts.
import {
  NoObjectGeneratedError,
  Output,
  ToolChoiceViolationError,
  generateText,
  streamText,
  type AssistantModelMessage,
  type FinishReason,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai"
import { Cause, Effect, Queue, Schema, Stream } from "effect"
import { cacheFor, GEMINI_CACHE_OFF_HEADER, type CacheMode } from "./cache.ts"
export type { CacheMode } from "./cache.ts" // the type of `Model.cache`
import type { Capabilities } from "./capabilities.ts"
import { compatStrictSchema } from "./compat-schema.ts"
import type { Observer } from "./exchange.ts"
import {
  NARRATIVE_PARAM_DESCRIPTION,
  resolveDeliverTool,
  toolNameProblem,
  type DeliverTool,
  type ResolvedDeliverTool,
} from "./deliver.ts"
import { Fault } from "./fault.ts"
import type { Format } from "./url.ts"

export type Message = ModelMessage
export type Part = TextStreamPart<Record<string, never>>

export {
  NARRATIVE_PARAM_DESCRIPTION,
  NARRATIVE_TOOL,
  NARRATIVE_TOOL_DESCRIPTION,
  TOOL_NAME_RE,
  isToolName,
  resolveDeliverTool,
  toolNameProblem,
  type DeliverTool,
  type ResolvedDeliverTool,
} from "./deliver.ts"
export type DeliverMode = "text" | "tool"

export type Effort = "off" | "low" | "medium" | "high" | "max"
export interface CallOptions {
  /** Stage name; goes out as the schema name on `object` and is what a fake or a trace sees. */
  name?: string
  maxRetries?: number
  maxOutputTokens?: number
  effort?: Effort
  deliver?: DeliverMode
  /** Narrative tool choice defaults to auto. */
  toolChoice?: "auto" | "force"
  /** The delivery tool's name, description and `text` parameter description under `deliver: "tool"`. */
  deliverTool?: DeliverTool
  /** A hat wraps the prompt into the delivery tool (#220): there is no stable prefix, so no cache is written. */
  wrapped?: boolean
  /** Merged under the model's own provider key. */
  providerOptions?: Record<string, Record<string, unknown>>
}

const GEMINI_BUDGET: Record<Effort, number> = { off: 0, low: 2048, medium: 8192, high: 24576, max: 32768 }
const GEMINI_1_RE = /(^|[/.])gemini-1(?:[.-]|$)/i
const GEMINI_2_RE = /(^|[/.])gemini-2(?:[.-]|$)/i
const GEMINI_PRE2_RE = /(^|[/.])gemini-pro(?:-vision)?$/i
const GEMINI_ROBOTICS_15_RE = /(^|[/.])gemini-robotics-er-1\.5(?:[.-]|$)/i
const GEMINI_ANY_RE = /(^|[/.])gemini-/i

const usesGemini3ThinkingLevel = (modelId: string): boolean =>
  GEMINI_ANY_RE.test(modelId) &&
  !GEMINI_1_RE.test(modelId) &&
  !GEMINI_2_RE.test(modelId) &&
  !GEMINI_PRE2_RE.test(modelId) &&
  !GEMINI_ROBOTICS_15_RE.test(modelId) &&
  !/gemini-3-pro-image/i.test(modelId)

const geminiThinkingConfig = (effort: Effort, modelId?: string): Record<string, unknown> => {
  const includeThoughts = effort !== "off"
  if (modelId !== undefined && usesGemini3ThinkingLevel(modelId)) {
    const thinkingLevel = effort === "off" ? "low" : effort === "max" ? "high" : effort
    return { thinkingLevel, includeThoughts }
  }
  let budget = GEMINI_BUDGET[effort]
  if (modelId !== undefined && GEMINI_2_RE.test(modelId)) {
    const min = /2\.5-pro/i.test(modelId) ? 128 : 0
    const max = /2\.5-pro/i.test(modelId) ? 32768 : 24576
    budget = Math.min(max, Math.max(min, budget))
  }
  return { thinkingBudget: budget, includeThoughts }
}

// Deckled's reasoning-effort table, cut to three formats. `off` is only sent where the format has an off value.
export const effortOptions = (
  format: Format,
  effort: Effort,
  modelId?: string,
): Record<string, Record<string, unknown>> => {
  switch (format) {
    case "anthropic":
      return {
        anthropic:
          effort === "off"
            ? { thinking: { type: "disabled" } }
            : { thinking: { type: "adaptive", display: "summarized" }, effort: effort === "max" ? "max" : effort },
      }
    case "gemini":
      return {
        google: { thinkingConfig: geminiThinkingConfig(effort, modelId) },
      }
    case "openai-compatible":
      return effort === "off" ? {} : { compat: { reasoningEffort: effort } }
  }
}

/** Effect Schema as an ai-sdk schema: Standard Schema for validation plus Standard JSON Schema for the wire. */
export const standard = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  s: S,
  options?: Parameters<typeof Schema.toStandardSchemaV1>[1],
) => {
  const v = Schema.toStandardSchemaV1(s, options)
  const j = Schema.toStandardJSONSchemaV1(s)
  return { "~standard": { ...v["~standard"], jsonSchema: j["~standard"].jsonSchema } }
}

/** Anthropic takes reasoning back only as a thinking block carrying its own reply's signature (or redacted data);
 *  @ai-sdk/anthropic drops any other reasoning part into a warning nobody reads, and an assistant message holding only
 *  such parts would go out as `content: []`, a 400. So unsigned reasoning (a Hat's written reasoning, another format's
 *  past reply) is dropped here on purpose, and a message left with nothing is not sent: `undefined`. */
export const signedOnly = (m: Message): Message | undefined => {
  if (m.role !== "assistant" || typeof m.content === "string") return m
  const content = m.content.filter((p) => {
    if (p.type !== "reasoning") return true
    const a = p.providerOptions?.anthropic
    return a?.signature != null || a?.redactedData != null
  })
  if (content.length === m.content.length) return m
  return content.length ? { ...m, content } : undefined
}

/** Wire placement. Anthropic takes a mid-conversation system message only directly after a user message (verified live:
 *  400 after assistant or tool_result), and @ai-sdk/anthropic hoists the first system block to top-level `system` when
 *  no leading system block opened the prompt (`head === 0`); those go out as `user`, content unchanged, while leading
 *  system messages (the head) stay untouched. Gemini takes system messages only as the leading run (they become
 *  systemInstruction; @ai-sdk/google throws on any later one), so every system message after the first non-system one
 *  goes out as user, content unchanged. */
export const wire = (format: Format, assembled: readonly Message[], prefill?: boolean): Message[] => {
  const messages: Message[] = []
  for (const m of assembled) {
    const kept = format === "anthropic" ? signedOnly(m) : m
    if (kept) {
      messages.push(kept)
      continue
    }
    // a message left out keeps its zone's cache breakpoint: it moves to the message before
    const cc = m.providerOptions?.anthropic?.cacheControl
    const prev = messages.at(-1)
    if (cc && prev)
      messages[messages.length - 1] = {
        ...prev,
        providerOptions: {
          ...prev.providerOptions,
          anthropic: { ...prev.providerOptions?.anthropic, cacheControl: cc },
        },
      }
  }
  // the one prefill rule: the request does not end in an assistant message (an assistant inside, or a tool result at the end, is fine)
  if (prefill === false && messages.at(-1)?.role === "assistant")
    throw new Error(
      "request ends in an assistant message, and this connection does not take a prefill (capabilities.prefill is false): end the hat's tail in a user or system message",
    )
  const head = messages.findIndex((m) => m.role !== "system")
  return messages.map((msg, i) => {
    if (msg.role !== "system") return msg
    const prev = messages[i - 1]?.role
    const rewrite =
      format === "anthropic"
        ? head === 0 || prev === "assistant" || prev === "tool"
        : format === "gemini" && head >= 0 && i > head
    return rewrite ? { ...msg, role: "user" } : msg
  })
}

/** Apply the bound connection's capabilities to a call's compiled messages before any SDK call. */
export const wireForModel = (model: Model, messages: readonly Message[]): Message[] => {
  if (model.tools === false && messages.some((m) => m.role === "tool"))
    throw new Error("hat tool handshake requires native tool calling on this connection")
  return wire(model.format, messages, model.prefill)
}

const mergeProviderOptions = (
  ...layers: Array<Record<string, Record<string, unknown>> | undefined>
): Record<string, Record<string, unknown>> => {
  const out: Record<string, Record<string, unknown>> = {}
  for (const layer of layers) {
    if (!layer) continue
    for (const [ns, val] of Object.entries(layer)) out[ns] = { ...out[ns], ...val }
  }
  return out
}

/** The safety threshold a gemini call sends for the four adjustable harm categories (the driver's `threshold` is
 *  shorthand for the wire's `safetySettings`, the upstream `HarmBlockThreshold` enum passed through; the Developer API
 *  and Vertex declare the same enum). `OFF` turns the adjustable filter off: nothing blocked, no ratings returned. It is
 *  the upstream's own default on the Developer API for Gemini 2.5 and later, and sending it also covers the channels
 *  and older models whose default still blocks (Vertex names `BLOCK_MEDIUM_AND_ABOVE`). `BLOCK_NONE` keeps the
 *  classifiers running and returns their scores without blocking; it is sent only to the 1.x generation, which
 *  predates `OFF`. Neither value touches the protections no setting adjusts (`PROHIBITED_CONTENT`, `SPII`). A caller's
 *  `providerOptions.google` overrides it; a refusal is never retried under another threshold. */
export const geminiThreshold = (modelId?: string): "OFF" | "BLOCK_NONE" =>
  modelId !== undefined && (GEMINI_1_RE.test(modelId) || GEMINI_PRE2_RE.test(modelId)) ? "BLOCK_NONE" : "OFF"

/** The SDK call's settings; `off`: the call writes no cache (`CompiledCache.off`), which Gemini is told in its body. */
export const settings = (format: Format, o: CallOptions, modelId?: string, off?: boolean) => ({
  allowSystemInMessages: true, // the head and mid-history lore are system messages in the message list; ai 7 refuses them by default
  maxOutputTokens: o.maxOutputTokens,
  maxRetries: o.maxRetries,
  ...(format === "gemini" && off ? { headers: { [GEMINI_CACHE_OFF_HEADER]: "off" } } : {}),
  // No sampling parameters: the harness holds no opinion on them. Claude rejects temperature, Kimi K2.5+ accepts
  // one fixed value only, and an unset field is never sent.
  providerOptions: mergeProviderOptions(
    format === "gemini" ? { google: { threshold: geminiThreshold(modelId) } } : undefined,
    o.effort ? effortOptions(format, o.effort, modelId) : undefined,
    o.providerOptions,
  ) as never,
})

export const Usage = Schema.Struct({
  input: Schema.mutableKey(Schema.Number),
  output: Schema.mutableKey(Schema.Number),
  cacheRead: Schema.mutableKey(Schema.Number),
  cacheWrite: Schema.mutableKey(Schema.Number),
  reasoning: Schema.optionalKey(Schema.mutableKey(Schema.Number)),
})
export type Usage = typeof Usage.Type
const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
export const usage = (u: LanguageModelUsage): Usage => ({
  input: u.inputTokens ?? 0,
  output: u.outputTokens ?? 0,
  cacheRead: u.inputTokenDetails.cacheReadTokens ?? 0,
  cacheWrite: u.inputTokenDetails.cacheWriteTokens ?? 0,
  ...(u.outputTokenDetails?.reasoningTokens ? { reasoning: u.outputTokenDetails.reasoningTokens } : {}),
})

export class ModelError extends Schema.TaggedError<ModelError>()("tavern/ModelError", {
  message: Schema.String,
  cause: Schema.Defect({ excludeCause: true }),
  fault: Schema.optional(Fault),
  usage: Schema.optional(Usage),
  partial: Schema.optional(Schema.String),
}) {}
// tryPromise wraps the rejection in an UnknownError; the ai-sdk error underneath carries the provider's message.
export const modelError = (wrapped: unknown) => {
  const cause = Cause.isUnknownError(wrapped) ? wrapped.cause : wrapped
  if (cause instanceof ModelError) return cause
  return new ModelError({ message: cause instanceof Error ? cause.message : String(cause), cause })
}

export const observedError = (wrapped: unknown, observer?: Observer, partial?: string, raw?: unknown) => {
  const error = modelError(wrapped)
  const out = partial ?? error.partial
  const fault = observer?.fail(error.fault ? error : error.cause, out, raw)
  if (
    fault &&
    error.cause &&
    typeof error.cause === "object" &&
    "errors" in error.cause &&
    Array.isArray(error.cause.errors)
  )
    fault.attempts = error.cause.errors.length
  if (!fault && (out === undefined || error.partial !== undefined)) return error
  const resolvedFault = fault ?? error.fault
  return new ModelError({
    message: fault ? fault.message : error.message,
    cause: error.cause,
    ...(resolvedFault && { fault: resolvedFault }),
    ...(error.usage && { usage: error.usage }),
    ...(out !== undefined && { partial: out }),
  })
}

/** A reply as the exchange observer reports it: the SDK's decoded parts, not wire text. Text and reasoning as written,
 *  a tool call as its name and arguments (`finish_record {"scene":"arrival"}`, the SDK's call id and provider options left
 *  out), any other part as its JSON. The tool messages the SDK appends are this program's own results, not the
 *  model's reply: the next request carries them, and the turn's outcome holds the last. */
export const replyText = (messages: readonly ModelMessage[]) =>
  messages
    .filter((m) => m.role !== "tool")
    .flatMap((m) =>
      typeof m.content === "string"
        ? [m.content]
        : m.content.map((p) =>
            p.type === "text" || p.type === "reasoning"
              ? p.text
              : p.type === "tool-call"
                ? `${p.toolName} ${JSON.stringify(p.input)}`
                : JSON.stringify(p, null, 2),
          ),
    )
    .join("\n")

export interface Model {
  connection?: string
  exchange?: Observer
  format: Format
  model: LanguageModel
  tools?: boolean // explicitly false disables native tool stages; absence uses the format baseline
  prefill: boolean // connection's `capabilities.prefill`; false rejects a trailing assistant message at the wire
  structured?: Capabilities["structured"] // `"schema"`, `"tool"` (forced single tool), or `"json"`
  reasoningBack?: boolean // connection's `capabilities.reasoningBack`: past turns' reasoning parts are sent back
  effort?: Effort
  maxOutputTokens?: number
  cache?: CacheMode // the connection's cache policy ("5m" | "1h" | "off"); cache.ts `compileCache` reads it
  hat?: string // the connection's hat, a library id (`Connection.hat`), read per request through makeSession's `hat`
}

const modelIdOf = (model: LanguageModel): string | undefined => {
  const id = typeof model === "string" ? model : model.modelId
  return id || undefined
}

export const effectiveOptions = (m: Model, o: CallOptions): CallOptions => ({
  ...(m.maxOutputTokens !== undefined && { maxOutputTokens: m.maxOutputTokens }),
  ...(m.effort !== undefined && { effort: m.effort }),
  ...o,
})

const structuredToolChoice = (
  format: Format,
  modelId: string | undefined,
  effort: Effort | undefined,
  toolName: string,
) =>
  effort &&
  effort !== "off" &&
  (format === "anthropic" || (format === "openai-compatible" && modelId !== undefined && /claude/i.test(modelId)))
    ? ("auto" as const)
    : { type: "tool" as const, toolName }

const narrativeSchema = (param: string) =>
  standard(Schema.Struct({ text: Schema.String.annotate({ description: param }) }))
const NARRATIVE_SCHEMA = narrativeSchema(NARRATIVE_PARAM_DESCRIPTION)
/** The delivery tool this call sends, defaults filled; a name not every vendor accepts throws before any request. */
const deliverToolOf = (o: CallOptions): ResolvedDeliverTool => {
  const tool = resolveDeliverTool(o.deliverTool)
  const problem = toolNameProblem(tool.name)
  if (problem) throw new Error(problem)
  return tool
}
const narrativeCall = (tool: ResolvedDeliverTool, choice: CallOptions["toolChoice"]) => ({
  tools: {
    [tool.name]: {
      description: tool.description,
      inputSchema: tool.param === NARRATIVE_PARAM_DESCRIPTION ? NARRATIVE_SCHEMA : narrativeSchema(tool.param),
    },
  },
  toolChoice: choice === "force" ? ({ type: "tool", toolName: tool.name } as const) : ("auto" as const),
})

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
}

const parseJsonKey = (raw: string): string => {
  try {
    return JSON.parse(raw)
  } catch {
    return raw.slice(1, -1)
  }
}

/** Pure incremental JSON prefix decoder for `{ "text": "..." }` tool arguments.
 *  Handles arbitrary chunk boundaries (including split `\n`, `\"`, `\\`, and `\uXXXX` + UTF-16 surrogate pairs),
 *  preceding keys/whitespace, sloppy raw control characters, and truncated/unclosed JSON on stop or `MAX_TOKENS`. */
export const narrativeDecoder = (): ((delta: string) => string) => {
  let depth = 0
  let inStr = false
  let strEsc = false
  let expect: "key" | "colon" | "val" = "key"
  let keyRaw = ""
  let wantText = false
  let inText = false
  let textEsc: false | true | string = false
  let high: number | null = null
  let done = false

  return (delta: string): string => {
    if (done || delta.length === 0) return ""
    let out = ""
    const flush = () => {
      if (high !== null) {
        out += String.fromCharCode(high)
        high = null
      }
    }
    const emit = (code: number) => {
      if (high !== null) {
        if (code >= 0xdc00 && code <= 0xdfff) {
          out += String.fromCharCode(high, code)
          high = null
          return
        }
        flush()
      }
      if (code >= 0xd800 && code <= 0xdbff) high = code
      else out += String.fromCharCode(code)
    }

    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i]
      if (inText) {
        if (typeof textEsc === "string") {
          if (/[0-9a-fA-F]/.test(ch)) {
            textEsc += ch
            if (textEsc.length === 4) {
              emit(Number.parseInt(textEsc, 16))
              textEsc = false
            }
          } else {
            flush()
            out += `\\u${textEsc}`
            textEsc = false
            i--
          }
        } else if (textEsc) {
          if (ch === "u") textEsc = ""
          else {
            flush()
            emit((SIMPLE_ESCAPES[ch] ?? ch).charCodeAt(0))
            textEsc = false
          }
        } else if (ch === '"') {
          flush()
          done = true
          break
        } else if (ch === "\\") {
          textEsc = true
        } else {
          emit(ch.charCodeAt(0))
        }
        continue
      }
      if (inStr) {
        if (depth === 1 && expect === "key") keyRaw += ch
        if (strEsc) strEsc = false
        else if (ch === "\\") strEsc = true
        else if (ch === '"') {
          inStr = false
          if (depth === 1 && expect === "key") {
            wantText = parseJsonKey(keyRaw) === "text"
            expect = "colon"
          } else if (depth === 1 && expect === "val") expect = "key"
        }
        continue
      }
      if (depth === 0) {
        if (ch === "{") {
          depth = 1
          expect = "key"
        }
        continue
      }
      if (depth === 1 && expect === "val") {
        if (ch === '"' && wantText) {
          inText = true
          continue
        }
        if (!/\s/.test(ch)) wantText = false
      }
      if (ch === '"') {
        inStr = true
        if (depth === 1 && expect === "key") keyRaw = '"'
      } else if (ch === "{" || ch === "[") {
        depth++
      } else if (ch === "}" || ch === "]") {
        depth--
        if (depth === 0) {
          done = true
          break
        }
        if (depth === 1) expect = "key"
      } else if (depth === 1) {
        if (ch === ":" && expect === "colon") expect = "val"
        else if (ch === ",") expect = "key"
      }
    }
    return out
  }
}

const upstreamOutputError = (
  message: string,
  modelId: string | undefined,
  cause?: unknown,
  used?: Usage,
  partial?: string,
): ModelError => {
  const origin = cause ?? new Error(message)
  return new ModelError({
    message,
    cause: origin,
    fault: { code: "upstream", status: 200, ...(modelId && { model: modelId }), message },
    ...(used && { usage: used }),
    ...(partial !== undefined && { partial }),
  })
}

const contentFilterMessage = (kind: string, rawFinishReason?: string) =>
  `${kind} blocked by content-filter${rawFinishReason ? ` (${rawFinishReason})` : ""}`

const missingOutputMessage = (finishReason: string, rawFinishReason?: string, detail?: string) =>
  `structured output missing (finishReason: ${finishReason}${rawFinishReason ? `, rawFinishReason: ${rawFinishReason}` : ""})${detail ? `: ${detail}` : ""}`

const malformedNarrativeMessage = (err?: unknown) => {
  const detail = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  return `malformed narrative tool arguments${detail ? `: ${detail}` : ""}`
}

export const parseJsonText = (raw: string): unknown => {
  const trimmed = raw.trim()
  const unfenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1] ?? trimmed
  return JSON.parse(unfenced)
}

/** Captures the raw LanguageModelV4 `doGenerate` finish/usage metadata so `ToolChoiceViolationError` (thrown by ai 7
 *  before step construction when a forced tool call is blocked by `content-filter` or falls back to text) retains
 *  `rawFinishReason` and `usage` without mutating the underlying model instance. */
const spyGenerate = (model: LanguageModel) => {
  let last: { unified: FinishReason; raw?: string; usage: Usage } | undefined
  if (
    typeof model !== "object" ||
    model === null ||
    !("specificationVersion" in model) ||
    model.specificationVersion !== "v4"
  )
    return { model, last: () => last }
  const wrapped = Object.create(model, {
    doGenerate: {
      value: async (opts: Parameters<typeof model.doGenerate>[0]) => {
        const res = await model.doGenerate(opts)
        last = {
          unified: res.finishReason.unified === "interrupted" ? "other" : res.finishReason.unified,
          raw: res.finishReason.raw,
          usage: {
            input: res.usage.inputTokens.total ?? 0,
            output: res.usage.outputTokens.total ?? 0,
            cacheRead: res.usage.inputTokens.cacheRead ?? 0,
            cacheWrite: res.usage.inputTokens.cacheWrite ?? 0,
            ...(res.usage.outputTokens.reasoning ? { reasoning: res.usage.outputTokens.reasoning } : {}),
          },
        }
        return res
      },
    },
  }) as LanguageModel
  return { model: wrapped, last: () => last }
}

type ViolationContent = ReadonlyArray<{
  type: string
  text?: string
  providerMetadata?: Record<string, Record<string, unknown>>
}>
const violationParts = (content: unknown): { text: string; reasoning: string | undefined; parts: ReplyPart[] } => {
  if (!Array.isArray(content)) return { text: "", reasoning: undefined, parts: [] }
  const parts: ReplyPart[] = []
  let text = ""
  let reasoning = ""
  let hasReasoning = false
  for (const p of content as ViolationContent) {
    if (p.type === "reasoning" && typeof p.text === "string") {
      hasReasoning = true
      reasoning += p.text
      parts.push({
        type: "reasoning",
        text: p.text,
        ...(p.providerMetadata && { providerOptions: p.providerMetadata as never }),
      })
    } else if (p.type === "text" && typeof p.text === "string") {
      text += p.text
      parts.push({ type: "text", text: p.text })
    }
  }
  return { text, reasoning: hasReasoning ? reasoning : undefined, parts }
}

const failStructured = (
  finishReason: string,
  rawFinishReason: string | undefined,
  modelId: string | undefined,
  used: Usage | undefined,
  partial: string | undefined,
  cause?: unknown,
  detail?: string,
): ModelError =>
  upstreamOutputError(
    finishReason === "content-filter"
      ? contentFilterMessage("structured output", rawFinishReason)
      : missingOutputMessage(finishReason, rawFinishReason, detail),
    modelId,
    cause,
    used,
    partial,
  )

export const object = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  m: Model,
  schema: S,
  messages: readonly Message[],
  o: CallOptions = {},
) =>
  Effect.flatMap(cacheFor(m, messages, o.wrapped), (cache) => {
    let partial: string | undefined
    return Effect.tryPromise({
      try: async (abortSignal) => {
        const eff = effectiveOptions(m, o)
        const modelId = modelIdOf(m.model)
        const wired = wireForModel(m, cache.messages)
        const output = standard(schema)
        const spy = spyGenerate(m.model)
        const toolMode = m.structured === "tool"
        const toolName = eff.name || "structured_output"
        const decode = Schema.decodeUnknownPromise(schema)

        // openai-compatible: gateways often enforce strict JSON Schema (`required` = all keys) even when `strict: false`.
        // `compatStrictSchema` maps optional keys to nullable required keys on the wire and strips synthetic nulls on decode.
        const compat = !toolMode && m.format === "openai-compatible"
        const jsonOnly = compat && m.structured === "json"
        const wireOutput = compat && !jsonOnly ? compatStrictSchema(output) : output
        const callOpts = compat
          ? {
              ...eff,
              providerOptions: {
                ...eff.providerOptions,
                compat: { ...eff.providerOptions?.compat, strictJsonSchema: false },
              },
            }
          : eff
        const requestMessages = jsonOnly
          ? [
              ...wired,
              {
                role: "system" as const,
                content: `Answer with one JSON object matching this JSON Schema:\n${JSON.stringify(output["~standard"].jsonSchema.input({ target: "draft-07" }))}`,
              },
            ]
          : wired

        const tools: ToolSet = { [toolName]: { description: "Return the structured output.", inputSchema: output } }
        let result: Awaited<ReturnType<typeof generateText>>
        try {
          result = await generateText({
            model: spy.model,
            messages: requestMessages,
            abortSignal,
            ...(toolMode
              ? { tools, toolChoice: structuredToolChoice(m.format, modelId, eff.effort, toolName) }
              : { output: Output.object({ schema: wireOutput, name: eff.name }) }),
            ...settings(m.format, callOpts, modelId, cache.off),
          })
        } catch (err) {
          if (toolMode && ToolChoiceViolationError.isInstance(err)) {
            const fin = spy.last()
            const finishReason = fin?.unified ?? err.finishReason
            const rawFinishReason = fin?.raw
            const used = fin?.usage ?? ZERO_USAGE
            const extracted = violationParts((err as { content?: unknown }).content)
            partial = extracted.text || undefined
            if (finishReason === "content-filter" || !extracted.text.trim())
              throw failStructured(finishReason, rawFinishReason, modelId, used, partial, err)
            let value: S["Type"]
            try {
              value = await decode(parseJsonText(extracted.text))
            } catch (decodeErr) {
              throw failStructured(
                finishReason,
                rawFinishReason,
                modelId,
                used,
                partial,
                decodeErr,
                decodeErr instanceof Error ? decodeErr.message : String(decodeErr),
              )
            }
            m.exchange?.finish(extracted.text)
            return { value, usage: used, finishReason, rawFinishReason }
          }
          if (!toolMode && NoObjectGeneratedError.isInstance(err)) {
            const fin = spy.last()
            const finishReason = fin?.unified ?? err.finishReason ?? "other"
            partial = err.text || undefined
            throw failStructured(finishReason, fin?.raw, modelId, fin?.usage, partial, err, err.message)
          }
          throw err
        }

        const body = replyText(result.response.messages)
        const used = usage(result.usage)
        partial = body || undefined
        if (result.finishReason === "content-filter")
          throw failStructured(result.finishReason, result.rawFinishReason, modelId, used, partial)
        let value: S["Type"] | undefined
        try {
          if (toolMode) {
            const call = result.toolCalls.find((c) => c.toolName === toolName) ?? result.toolCalls[0]
            if (call !== undefined) {
              if (call.invalid) throw call.error ?? new Error("invalid tool arguments")
              value = await decode(typeof call.input === "string" ? parseJsonText(call.input) : call.input)
            } else if (result.text.trim()) {
              value = await decode(parseJsonText(result.text))
            }
          } else {
            value = result.output
          }
        } catch (err) {
          throw failStructured(
            result.finishReason,
            result.rawFinishReason,
            modelId,
            used,
            partial,
            err,
            err instanceof Error ? err.message : String(err),
          )
        }
        if (value === undefined)
          throw failStructured(result.finishReason, result.rawFinishReason, modelId, used, partial)
        m.exchange?.finish(body)
        return { value, usage: used, finishReason: result.finishReason, rawFinishReason: result.rawFinishReason }
      },
      catch: (e) => observedError(e, m.exchange, partial),
    })
  })

export type ReplyPart = Extract<
  Exclude<AssistantModelMessage["content"], string>[number],
  { type: "text" | "reasoning" }
>
const replyParts = (m: AssistantModelMessage | undefined): ReplyPart[] =>
  m === undefined
    ? []
    : typeof m.content === "string"
      ? [{ type: "text", text: m.content }]
      : m.content.filter((p): p is ReplyPart => p.type === "text" || p.type === "reasoning")

const narrativeReplyParts = (m: AssistantModelMessage | undefined, text: string, toolName: string): ReplyPart[] => {
  const reasoning = replyParts(m).filter((p): p is Extract<ReplyPart, { type: "reasoning" }> => p.type === "reasoning")
  // When Gemini attaches thoughtSignature to the functionCall part rather than the preceding thought part, preserve it
  // on the last reasoning part so `Reply.parts` stays strictly `reasoning + { type: "text", text }` with zero tool parts.
  if (reasoning.length > 0 && m && Array.isArray(m.content)) {
    const toolPart = m.content.find(
      (p): p is Extract<typeof p, { type: "tool-call" }> => p.type === "tool-call" && p.toolName === toolName,
    )
    const last = reasoning.at(-1)
    if (last && toolPart?.providerOptions && !last.providerOptions)
      reasoning[reasoning.length - 1] = { ...last, providerOptions: toolPart.providerOptions }
  }
  return [...reasoning, { type: "text", text }]
}

const extractNarrativeInputText = (input: unknown, fallbackDecoded?: string): string => {
  if (input && typeof input === "object" && "text" in input && typeof (input as { text?: unknown }).text === "string")
    return (input as { text: string }).text
  if (fallbackDecoded !== undefined && fallbackDecoded.length > 0) return fallbackDecoded
  if (typeof input === "string") return narrativeDecoder()(input)
  return ""
}

type NarrativeToolCall = {
  toolCallId: string
  toolName: string
  input: unknown
  invalid?: boolean
  error?: unknown
}

const resolveNarrativeCalls = (
  calls: readonly NarrativeToolCall[],
  toolName: string,
  finishReason: FinishReason,
  modelId: string | undefined,
  used: Usage,
  fallbackPartial: string | undefined,
  decodedByCall?: ReadonlyMap<string, string>,
  decodedNarrative = "",
): string | undefined => {
  const narrativeCalls = calls.filter((c) => c.toolName === toolName)
  if (narrativeCalls.length === 0 && !decodedByCall?.size) return undefined
  const invalidCall = finishReason !== "length" ? narrativeCalls.find((c) => c.invalid) : undefined
  if (invalidCall) {
    const rawInput =
      fallbackPartial ?? (typeof invalidCall.input === "string" ? invalidCall.input : JSON.stringify(invalidCall.input))
    throw upstreamOutputError(
      malformedNarrativeMessage(invalidCall.error),
      modelId,
      invalidCall.error,
      used,
      rawInput || decodedNarrative || undefined,
    )
  }
  // At the token limit the SDK can omit an unfinished call from toolCalls; keep its streamed prefix in call order.
  const textByCall = new Map(finishReason === "length" ? decodedByCall : undefined)
  for (const call of narrativeCalls) {
    const prefix = decodedByCall?.get(call.toolCallId)
    textByCall.set(
      call.toolCallId,
      call.invalid ? prefix || extractNarrativeInputText(call.input) : extractNarrativeInputText(call.input, prefix),
    )
  }
  return textByCall.size ? [...textByCall.values()].join("") : decodedNarrative
}

export const text = (m: Model, messages: readonly Message[], o: CallOptions = {}) =>
  Effect.flatMap(cacheFor(m, messages, o.wrapped), (cache) =>
    Effect.tryPromise({
      try: async (abortSignal) => {
        const eff = effectiveOptions(m, o)
        const modelId = modelIdOf(m.model)
        const wired = wireForModel(m, cache.messages)
        const tool = eff.deliver === "tool" ? deliverToolOf(eff) : undefined
        const spy = tool ? spyGenerate(m.model) : undefined
        try {
          const r = await generateText({
            model: spy ? spy.model : m.model,
            messages: wired,
            abortSignal,
            ...(tool && narrativeCall(tool, eff.toolChoice)),
            ...settings(m.format, eff, modelId, cache.off),
          })
          const body = replyText(r.response.messages)
          const used = usage(r.usage)
          const assistant = r.response.messages.find((msg): msg is AssistantModelMessage => msg.role === "assistant")
          const resolvedText = tool
            ? resolveNarrativeCalls(r.toolCalls, tool.name, r.finishReason, modelId, used, body || undefined)
            : undefined
          m.exchange?.finish(body)
          const delivered = resolvedText !== undefined && tool !== undefined
          return {
            text: delivered ? resolvedText : r.text,
            reasoning: r.reasoningText,
            /** The reply as parts the provider will take back: text, and reasoning with its signature in providerOptions. */
            parts: delivered ? narrativeReplyParts(assistant, resolvedText, tool.name) : replyParts(assistant),
            usage: used,
            finishReason: delivered && r.finishReason === "tool-calls" ? ("stop" as const) : r.finishReason,
            rawFinishReason: r.rawFinishReason,
          }
        } catch (err) {
          if (tool && ToolChoiceViolationError.isInstance(err)) {
            const fin = spy?.last()
            const extracted = violationParts((err as { content?: unknown }).content)
            m.exchange?.finish([extracted.reasoning, extracted.text].filter(Boolean).join("\n"))
            return {
              text: extracted.text,
              reasoning: extracted.reasoning,
              parts: extracted.parts,
              usage: fin?.usage ?? ZERO_USAGE,
              finishReason: fin?.unified ?? err.finishReason,
              rawFinishReason: fin?.raw,
            }
          }
          throw err
        }
      },
      catch: (e) => observedError(e, m.exchange),
    }),
  )

export interface Reply {
  text: string
  parts: ReplyPart[]
  usage: Usage
  finishReason: FinishReason
  rawFinishReason?: string
}
/** One streaming request with two faces: `parts` as ai-sdk emits them (the finish part carries usage), and `reply`,
 *  what `text` would have returned, resolved once `parts` is drained. Interrupting `parts` aborts the request.
 *  Cancelling ai-sdk's iterator early leaves a promise rejecting with `undefined` (ai 7.0.62, verified live), which
 *  would crash the process. So the iterator is never cancelled: interruption aborts the signal and the drain runs on
 *  to the `abort` part ai-sdk then emits, which is dropped. */
export const streamed = (m: Model, messages: readonly Message[], o: CallOptions = {}) =>
  cacheFor(m, messages, o.wrapped).pipe(
    Effect.flatMap((cache) =>
      Effect.try({
        try: () => {
          const eff = effectiveOptions(m, o)
          const tool = eff.deliver === "tool" ? deliverToolOf(eff) : undefined
          return { eff, off: cache.off, tool, wired: wireForModel(m, cache.messages) }
        },
        catch: modelError,
      }),
    ),
    Effect.map(({ eff, off, tool, wired }) => {
      const modelId = modelIdOf(m.model)
      const ac = new AbortController()
      const r = streamText({
        model: m.model,
        messages: wired,
        abortSignal: ac.signal,
        // the failure reaches the caller as the stream's error part; ai-sdk's default here prints the whole error
        // object, stack and all, to the console
        onError: () => {},
        includeRawChunks: !!m.exchange,
        ...(tool && narrativeCall(tool, eff.toolChoice)),
        ...settings(m.format, eff, modelId, off),
      })
      let decodedNarrative = ""
      const decodedByCall = new Map<string, string>()
      let violationFinishReason: FinishReason | undefined
      const resolveFinishReason = (raw: FinishReason): FinishReason =>
        violationFinishReason ?? (decodedByCall.size > 0 && raw === "tool-calls" ? "stop" : raw)

      const parts = Stream.callback<Part, ModelError>(
        (queue) =>
          Effect.gen(function* () {
            let partial = ""
            const decoders = new Map<string, (delta: string) => string>()
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                m.exchange?.finish(partial)
                ac.abort()
              }),
            )
            yield* Effect.promise(async () => {
              let lastRaw: unknown
              try {
                for await (const p of r.fullStream as AsyncIterable<Part>) {
                  if (p.type === "raw") {
                    // Drivers emit the wire chunk immediately before its decoded part. Only an
                    // error envelope belongs to the following error; a broken socket has no such chunk.
                    const raw = p.rawValue
                    lastRaw =
                      raw && typeof raw === "object" && ("error" in raw || ("type" in raw && raw.type === "error"))
                        ? raw
                        : undefined
                    continue
                  }
                  if (p.type === "error") {
                    if (tool && ToolChoiceViolationError.isInstance(p.error)) {
                      violationFinishReason = p.error.finishReason
                      lastRaw = undefined
                      continue
                    }
                    Queue.failCauseUnsafe(queue, Cause.fail(observedError(p.error, m.exchange, partial, lastRaw)))
                    return
                  }
                  lastRaw = undefined
                  if (tool) {
                    if (p.type === "tool-input-start") {
                      if (p.toolName === tool.name) {
                        decoders.set(p.id, narrativeDecoder())
                        decodedByCall.set(p.id, "")
                        Queue.offerUnsafe(queue, { type: "text-start", id: p.id })
                      }
                      continue
                    }
                    if (p.type === "tool-input-delta") {
                      const chunk = decoders.get(p.id)?.(p.delta) ?? ""
                      if (chunk.length > 0) {
                        decodedByCall.set(p.id, (decodedByCall.get(p.id) ?? "") + chunk)
                        decodedNarrative += chunk
                        if (m.exchange) partial += chunk
                        Queue.offerUnsafe(queue, { type: "text-delta", id: p.id, text: chunk })
                      }
                      continue
                    }
                    if (p.type === "tool-input-end") {
                      if (decodedByCall.has(p.id)) Queue.offerUnsafe(queue, { type: "text-end", id: p.id })
                      continue
                    }
                    if (p.type === "tool-call") {
                      if (p.toolName === tool.name && !decodedByCall.has(p.toolCallId)) {
                        const chunk = extractNarrativeInputText(p.input)
                        decodedByCall.set(p.toolCallId, chunk)
                        if (chunk.length > 0) {
                          decodedNarrative += chunk
                          if (m.exchange) partial += chunk
                          Queue.offerUnsafe(queue, { type: "text-start", id: p.toolCallId })
                          Queue.offerUnsafe(queue, { type: "text-delta", id: p.toolCallId, text: chunk })
                          Queue.offerUnsafe(queue, { type: "text-end", id: p.toolCallId })
                        }
                      }
                      continue
                    }
                    if (p.type === "tool-error") continue
                    if (
                      (p.type === "text-start" || p.type === "text-delta" || p.type === "text-end") &&
                      decodedByCall.size > 0
                    )
                      continue
                  }
                  if (m.exchange && (p.type === "text-delta" || p.type === "reasoning-delta")) partial += p.text
                  if (p.type === "finish" || p.type === "abort") m.exchange?.finish(partial)
                  if (p.type === "finish" || p.type === "finish-step") {
                    Queue.offerUnsafe(queue, { ...p, finishReason: resolveFinishReason(p.finishReason) })
                    continue
                  }
                  if (p.type !== "abort") Queue.offerUnsafe(queue, p)
                }
                Queue.endUnsafe(queue)
              } catch (e) {
                Queue.failCauseUnsafe(queue, Cause.fail(observedError(e, m.exchange, partial)))
              }
            })
          }),
        { bufferSize: Infinity },
      )
      const reply: Effect.Effect<Reply, ModelError> = Effect.tryPromise({
        try: async (): Promise<Reply> => {
          const [rawMessages, rawUsage, rawReason, rawFinishReason] = await Promise.all([
            r.responseMessages,
            r.usage,
            r.finishReason,
            r.rawFinishReason,
          ])
          const used = usage(rawUsage)
          const assistant = rawMessages.find((msg): msg is AssistantModelMessage => msg.role === "assistant")
          const resolvedText = tool
            ? resolveNarrativeCalls(
                await r.toolCalls,
                tool.name,
                rawReason,
                modelId,
                used,
                undefined,
                decodedByCall,
                decodedNarrative,
              )
            : undefined
          if (resolvedText !== undefined && tool)
            return {
              text: resolvedText,
              parts: narrativeReplyParts(assistant, resolvedText, tool.name),
              usage: used,
              finishReason: resolveFinishReason(rawReason),
              rawFinishReason,
            }
          return {
            text: await r.text,
            parts: replyParts(assistant),
            usage: used,
            finishReason: resolveFinishReason(rawReason),
            rawFinishReason,
          }
        },
        catch: modelError,
      })
      return { parts, reply }
    }),
  )
export const stream = (m: Model, messages: readonly Message[], o: CallOptions = {}): Stream.Stream<Part, ModelError> =>
  Stream.unwrap(Effect.map(streamed(m, messages, o), (s) => s.parts))
