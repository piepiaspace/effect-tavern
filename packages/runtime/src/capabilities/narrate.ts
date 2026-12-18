// Narrate: the scene's prose, streamed from the narrate model over the compiled narrate document. A Stop halts the
// stream and keeps what it wrote; a `length` finish is asked to go on once, with the partial as a trailing assistant
// message, when the connection declares `prefill`; prose cut off upstream stands, marked truncated.
import {
  CallCadenceRef,
  ModelError,
  modelError,
  streamed,
  type Message,
  type Model,
  type Usage,
} from "@effect-tavern/provider"
import { readFault } from "@effect-tavern/provider/src/fault.ts"
import { Context, Effect, Schema, Stream } from "effect"
import type { Hat } from "../fragment.ts"
import { textOf as proseOf, type Turn } from "../journal.ts"
import { failedCall, NO_USAGE, nameOf, type DeliveryMeta } from "../pipeline/calls.ts"
import type { DraftTarget } from "../session.ts"
import type { ProseStatus } from "../stage-state.ts"
import type { MessageTrace, WireErrorInfo } from "../trace.ts"
import {
  asCapabilityError,
  CapabilityError,
  ModelRouter,
  TraceSinkRef,
  TurnSignalRef,
  type CapabilityTraceEvent,
  type ModelFailure,
} from "./env.ts"
import {
  compileNarrate,
  narratePromptOf,
  NarratePromptRequest,
  type NarratePrompt,
  type CompiledPrompt,
} from "./prompt.ts"
import { stripTraceRawText } from "./prompt-parts.ts"
import { routed, type RouteModels } from "./router.ts"
import { Fault } from "@effect-tavern/provider/src/fault.ts"

/** What narrate writes from: the narrate document's materials, as an outside caller hands them in (a card and the
 *  player's rows) or as a story assembled them. The model's hat and wire say are its own. */
export const NarrateInput = NarratePromptRequest.mapFields(({ hat: _hat, wire: _wire, ...rest }) => rest)
export type NarrateInput = (typeof NarrateInput.Type | NarratePrompt) & {
  /** Where the prose streams before a story lands it, on the stage event. */
  readonly draft?: DraftTarget
}

/** What a narration gave: prose that ended, was stopped, or was cut off upstream (with the fault that cut it), or
 *  nothing (stopped before a character). A failure before any prose fails the narration itself. */
export const NarrateOutput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prose"),
    parts: Schema.Array(Schema.Json),
    proseStatus: Schema.Literals(["generated", "stopped", "truncated"]),
    fault: Schema.optionalKey(Fault),
  }),
  Schema.Struct({ kind: Schema.Literal("none") }),
])
export type NarrateOutput =
  | {
      readonly kind: "prose"
      readonly parts: Turn["reply"]
      readonly proseStatus: Extract<ProseStatus, "generated" | "stopped" | "truncated">
      readonly fault?: Fault
    }
  | { readonly kind: "none" }

/** The call options a narrate request's hat asks for: the delivery tool as request.ts resolved it. */
const narrativeDelivery = (hat: Hat | undefined, req: Pick<CompiledPrompt, "tool">) =>
  hat?.deliver === "tool"
    ? {
        deliver: "tool" as const,
        toolChoice: hat.toolChoice,
        ...(req.tool && {
          deliverTool: { name: req.tool.name, description: req.tool.description, param: req.tool.param },
        }),
      }
    : undefined
const deliveryMeta = (
  delivery: ReturnType<typeof narrativeDelivery>,
  req: Pick<CompiledPrompt, "wrap" | "cache">,
): DeliveryMeta | undefined => {
  if (!delivery && !req.cache) return undefined
  return {
    ...(delivery && {
      deliver: "tool" as const,
      ...(delivery.deliverTool && { tool: delivery.deliverTool }),
      ...(req.wrap && {
        wrap: {
          traces: stripTraceRawText(req.wrap.traces),
          sections: req.wrap.sections,
          context: req.wrap.context,
        },
      }),
    }),
    ...(req.cache && { cache: req.cache }),
  }
}

const checkDeliver = (delivery: ReturnType<typeof narrativeDelivery>, M: Model, msgs: readonly Message[]) => {
  if (!delivery) return undefined
  if (M.tools === false)
    return modelError(new Error("hat deliver: tool requires native tool calling on this connection"))
  if (msgs.at(-1)?.role === "assistant")
    return modelError(new Error("hat deliver: tool cannot end in an assistant prefill"))
  return undefined
}

const contentFilterError = (r: { text: string; rawFinishReason?: string }, model: string | undefined): ModelError => {
  const reason = r.rawFinishReason ? `content-filter (${r.rawFinishReason})` : "content-filter"
  const where = r.text.length > 0 ? `output cut off after ${r.text.length} chars` : "output blocked empty"
  const message = `narrate blocked by ${reason}: ${where}`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

const emptyReplyError = (
  r: {
    finishReason: string
    rawFinishReason?: string
    parts: readonly { type: string; text: string }[]
    reasoning?: string
  },
  model: string | undefined,
): ModelError => {
  const finish = r.rawFinishReason ? `${r.finishReason} (${r.rawFinishReason})` : r.finishReason
  const hasReasoning = r.parts.some((p) => p.type === "reasoning" && p.text.length > 0) || Boolean(r.reasoning)
  const detail = hasReasoning ? "reasoning returned with no prose" : "0 prose chars"
  const message = `empty reply from upstream (finishReason: ${finish}; ${detail})`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

export const executeNarrate = (input: NarrateInput): Effect.Effect<NarrateOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const prompt = narratePromptOf(input)
    const target = input.draft
    const router = yield* ModelRouter
    const { emit } = yield* TraceSinkRef
    const signal = yield* TurnSignalRef
    yield* emit({ kind: "stage", phase: "narrate", ...(target && { draft: target }) })
    // No output cap by default: the model's own limit (128k on Haiku) is the ceiling. A cap is connection config.
    const M = yield* router.modelFor("narrate")
    const opts = { name: "narrate", maxOutputTokens: M.maxOutputTokens, effort: M.effort }
    const model = nameOf(M.model)
    /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
     *  (a value here: prose written before it stands). Its call is reported however it ends. */
    const segment = (
      msgs: Message[],
      delivery: ReturnType<typeof narrativeDelivery>,
      req: Pick<CompiledPrompt, "wrap" | "cache">,
      meta: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo },
      priorParts: readonly { type: "text" | "reasoning"; text: string }[] = [],
    ) =>
      Effect.gen(function* () {
        const t0 = Date.now()
        const marked = deliveryMeta(delivery, req)
        let text = ""
        let finished = false
        let reported = false
        const report = (e: CapabilityTraceEvent) => Effect.suspend(() => ((reported = true), emit(e)))
        const landed = (out: unknown, usage: Usage) =>
          report({
            kind: "call",
            phase: "narrate",
            msgs,
            out,
            usage,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
            ...(meta.trace && { trace: meta.trace }),
            ...(meta.wireError && { wireError: meta.wireError }),
            ...marked,
          })
        const streaming = Effect.gen(function* () {
          const invalid = checkDeliver(delivery, M, msgs)
          if (invalid) return yield* Effect.fail(invalid)
          const { parts, reply } = yield* streamed(M, msgs, {
            ...opts,
            ...delivery,
            ...(req.wrap && { wrapped: true }),
          })
          yield* Stream.runForEach(parts, (part) => {
            if (part.type === "text-delta") {
              text += part.text
              if (part.text.length > 0 && text.trim().length > 0) signal.markProse()
            }
            if (part.type === "finish") finished = true
            return part.type === "text-delta" || part.type === "reasoning-delta"
              ? emit({ kind: "delta", part })
              : Effect.void
          })
          return finished ? yield* reply : undefined
        })
        // a Stop cuts the call wherever it is (waiting on the upstream's first byte or mid-stream), at once: the
        // text so far is the reply (undefined: cut)
        const r = yield* Effect.result(Effect.raceFirst(streaming, signal.onStop.pipe(Effect.as(undefined)))).pipe(
          Effect.onInterrupt(() =>
            reported ? Effect.void : landed(text ? { text, status: "cancelled" } : { status: "cancelled" }, NO_USAGE),
          ),
        )
        const failing = (e: ModelError, extra: { out?: unknown; usage?: Usage }) =>
          report(failedCall("narrate", msgs, model, t0, e, { ...meta, ...marked, ...extra }))
        if (r._tag === "Failure") {
          yield* failing(r.failure, text ? { out: text } : {})
          return { parts: text ? [{ type: "text" as const, text }] : [], text, error: r.failure }
        }
        const done = r.success
        if (!done) {
          // stopped: what it wrote is its output; stopped before a word, the call says cancelled
          yield* landed(text || { status: "cancelled" }, NO_USAGE)
          return { parts: [{ type: "text" as const, text }], text, cut: true }
        }
        const extra = { out: done.text || undefined, usage: done.usage }
        if (done.finishReason === "content-filter") {
          const error = contentFilterError(done, model)
          yield* failing(error, extra)
          return { parts: done.parts, text: done.text, error }
        }
        const willResume =
          priorParts.length === 0 &&
          done.finishReason === "length" &&
          M.prefill &&
          !delivery &&
          done.text.trim().length > 0
        if (!willResume && !proseOf([...priorParts, ...done.parts]).trim()) {
          const error = emptyReplyError(done, model)
          yield* failing(error, extra)
          return { parts: done.parts, text: done.text, error }
        }
        yield* landed(done.text, done.usage)
        return { parts: done.parts, text: done.text, finishReason: done.finishReason }
      })
    const worn = M.hat === undefined ? undefined : router.hat(M.hat)
    const prep = compileNarrate({
      ...prompt,
      hat: worn,
      wire: {
        format: M.format,
        prefill: M.prefill,
        reasoningBack: M.reasoningBack,
        cache: M.cache,
        cadence: yield* Effect.service(CallCadenceRef),
      },
    })
    const delivery = narrativeDelivery(worn, prep)
    const trace = stripTraceRawText(prep.traces)
    const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
    const first = yield* segment(prep.messages, delivery, prep, { trace, wireError: prep.wireError })
    // the salvage: prose written stands, nothing written lands nothing
    if (first.error)
      return blank(first.parts)
        ? yield* Effect.fail(first.error)
        : { kind: "prose", parts: first.parts, proseStatus: "truncated", fault: readFault(first.error) }
    if (first.cut)
      return blank(first.parts) ? { kind: "none" } : { kind: "prose", parts: first.parts, proseStatus: "stopped" }
    if (first.finishReason !== "length" || !M.prefill || delivery)
      return { kind: "prose", parts: first.parts, proseStatus: "generated" }
    yield* emit({ kind: "stage", phase: "narrate" }) // the same draft goes on: no target
    const second = yield* segment(
      [...prep.messages, { role: "assistant", content: first.text }],
      delivery,
      prep,
      {
        trace: [
          ...trace,
          {
            index: prep.messages.length,
            zone: "tail",
            subzone: "continuation",
            role: "assistant",
            wiredRole: "assistant",
            contentKind: "text",
            chars: first.text.length,
            spans: [],
          },
        ],
      },
      first.parts,
    ) // resume with the partial as prefix
    const parts = [...first.parts, ...second.parts]
    if (second.error) return { kind: "prose", parts, proseStatus: "truncated", fault: readFault(second.error) }
    return { kind: "prose", parts, proseStatus: second.cut ? "stopped" : "generated" }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class NarrateCapability extends Context.Service<
  NarrateCapability,
  { readonly execute: (input: NarrateInput) => Effect.Effect<NarrateOutput, CapabilityError, ModelRouter> }
>()("tavern/NarrateCapability") {
  static readonly live: NarrateCapability["Service"] = {
    execute: (input) => executeNarrate(input).pipe(Effect.mapError(asCapabilityError("narrate"))),
  }
}

export const narrate = (input: NarrateInput, models: RouteModels): Promise<NarrateOutput> =>
  Effect.runPromise(routed(NarrateCapability.live.execute(input), models))
