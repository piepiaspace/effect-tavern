import { ExternalStageToolsRef } from "./env.ts"
import { stageTools } from "../stage-tools/index.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import { observationFields, observeInput } from "./observation.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import { agentCadence } from "../stage-execution.ts"
import { Disclosures } from "./transcript.ts"
import { disclosuresOf } from "../lore-delivery.ts"
import { contextLookup, resourcesAt } from "../context.ts"
// Narrate: the scene's prose, streamed from the narrate model over the narrate document, which its provider compiles
// and reports as sent. A Stop halts the stream and keeps what it wrote; a `length` finish is asked to go on once, with
// the partial as a trailing assistant message, when the connection declares `prefill`; prose cut off upstream stands,
// marked truncated.
import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import { Fault, ModelError, readFault, type Usage } from "@effect-tavern/provider/src/fault.ts"
import { contentFilterMessage, streamed, upstreamOutputError, type Message } from "@effect-tavern/provider/src/call.ts"
import { Effect, Schema, Stream } from "effect"
import type { WindowView } from "../budget.ts"
import type { Hat } from "../fragment.ts"
import { textOf as proseOf, type Turn } from "../journal.ts"
import { failedCall, NO_USAGE, nameOf, type CallRequest } from "../pipeline/calls.ts"
import { Rejected, toRejected } from "../rejected.ts"
import type { DraftTarget } from "../session.ts"
import type { ProseStatus } from "../stage-state.ts"
import type { MessageTrace, WireErrorInfo } from "../trace.ts"
import { ModelRouter, TraceSinkRef, TurnSignalRef, type CapabilityTraceEvent, type ModelFailure } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import {
  assembleNarrate,
  narratePromptOf,
  NarratePromptRequest,
  type NarrateDocument,
  type NarratePrompt,
} from "./prompt.ts"
import { breakpointed, stripOmittedRawText, stripTraceRawText } from "./prompt-parts.ts"

/** What narrate writes from: the narrate document's materials, as an outside caller hands them in (a card and the
 *  player's rows) or as a story assembled them. The model's hat and wire say are its own. */
export const NarrateInput = NarratePromptRequest.mapFields(({ hat: _hat, wire: _wire, ...rest }) => ({
  ...rest,
  ...observationFields,
  /** Layers already disclosed this turn, as returned by lookup. */
  disclosures: Schema.optionalKey(Disclosures),
}))
export type NarrateInput = (typeof NarrateInput.Type | NarratePrompt) & {
  /** Where the prose streams before a story lands it, on the stage event. */
  readonly view?: StageView
  readonly draft?: DraftTarget
  /** A story's request: the window its `history` was cut to (derived.ts `window`), which its call carries; none, an
   *  outside caller's history goes as given. */
  readonly window?: WindowView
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
const narrativeDelivery = (hat: Hat | undefined, req: Pick<NarrateDocument, "tool">) =>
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
  req: Pick<NarrateDocument, "wrap">,
): Partial<CallRequest> | undefined =>
  delivery && {
    deliver: "tool" as const,
    ...(delivery.deliverTool && { tool: delivery.deliverTool }),
    ...(req.wrap && {
      wrap: {
        traces: stripTraceRawText(req.wrap.traces),
        sections: req.wrap.sections,
        context: req.wrap.context,
      },
    }),
  }

const DeliverProseInput = Schema.Struct({ text: Schema.String.check(Schema.isNonEmpty()) })

export const executeNarrate = (
  input: NarrateInput,
): Effect.Effect<NarrateOutput, ModelFailure | Rejected, ModelRouter> =>
  Effect.gen(function* () {
    const prompt = yield* Effect.try({ try: () => narratePromptOf(input), catch: toRejected })
    const target = input.draft
    const router = yield* ModelRouter
    const { emit } = yield* TraceSinkRef
    const signal = yield* TurnSignalRef
    yield* emit({ kind: "stage", phase: "narrate", ...(target && { draft: target }) })
    // the output cap and the effort are the model entry's own (provider call.ts `effectiveOptions`)
    const M = yield* router.modelFor("narrate")
    if (input.execution === "agent") {
      const external = (yield* ExternalStageToolsRef).narrate
      const history = "resolvedTrace" in input ? undefined : input
      const view =
        input.view ??
        observeInput(history ?? {}, {
          compiled: prompt.compiledState,
          state: prompt.state.state as Schema.Json,
          ...(prompt.lore && {
            lookup: contextLookup(
              resourcesAt({
                lore: prompt.lore,
                state: prompt.state,
                seen: [
                  ...(history?.turns?.flatMap((t) => t.disclosures ?? []) ?? []),
                  ...(history?.disclosures ?? disclosuresOf(prompt.lore, prompt.told)),
                ],
                packs: prompt.resolvedTrace.resolved.entries,
              }),
              prompt.told,
            ),
          }),
        })
      const worn = M.hat === undefined ? undefined : router.hat(M.hat)
      const document = assembleNarrate({
        ...prompt,
        hat: worn,
        execution: "agent",
        wire: { format: M.format, reasoningBack: M.reasoningBack },
      })
      let text = ""
      const deliver = loopTool(
        DeliverProseInput,
        "Deliver the complete final scene in text. Only this tool writes prose to the reader.",
        async () => ({ ok: true, value: { delivered: true } }),
      )
      const cadence = yield* CallCadenceRef
      const run = yield* Effect.result(
        router
          .native(
            "narrate",
            () => document.messages,
            {
              tools: { ...stageTools("narrate", view), ...external, deliver },
              completion: { kind: "tool", tool: "deliver", explorationSteps: 7, streamTextField: "text" },
              budget: {
                maxSteps: 8,
                maxStepInputTokens: 131072,
                maxTotalInputTokens: 524288,
                maxActiveComputeMs: 300_000,
              },
              call: { name: "narrate" },
            },
            {
              resolved: M,
              narration: {
                trace: stripTraceRawText(document.traces),
                omitted: document.omitted,
                window: input.window,
                deliveredText: () => text,
                onText: (chunk) => {
                  text += chunk
                  return emit({ kind: "delta", part: { type: "text-delta", id: "deliver", text: chunk } })
                },
              },
            },
          )
          .pipe(Effect.provideService(CallCadenceRef, agentCadence("narrate", cadence))),
      )
      const parts: Turn["reply"] = [{ type: "text", text }]
      if (run._tag === "Failure") {
        if (!text.trim()) return yield* Effect.fail(run.failure)
        return { kind: "prose", parts, proseStatus: "truncated", fault: readFault(run.failure) }
      }
      const outcome = run.success
      if (outcome.status === "stopped")
        return text.trim() ? { kind: "prose", parts, proseStatus: "stopped" } : { kind: "none" }
      if (!text.trim())
        return yield* new ModelError({
          cause: outcome,
          message: `narrate agent did not deliver prose (${outcome.status === "budget_exhausted" ? outcome.reason : outcome.status})`,
        })
      return { kind: "prose", parts, proseStatus: outcome.status === "completed" ? "generated" : "truncated" }
    }
    const opts = { name: "narrate" }
    const model = nameOf(M.model)
    /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
     *  (a value here: prose written before it stands). Its call is reported however it ends. */
    const segment = (
      msgs: Message[],
      delivery: ReturnType<typeof narrativeDelivery>,
      req: Pick<NarrateDocument, "wrap">,
      meta: { trace: readonly MessageTrace[]; wireError?: WireErrorInfo },
      priorParts: readonly { type: "text" | "reasoning"; text: string }[] = [],
    ) =>
      Effect.gen(function* () {
        const t0 = Date.now()
        let sent: CompiledCache | undefined
        /** What the call reports of its request, the same however it ends: as the provider compiled it (cache.ts
         *  `onSend`), its breakpoints on the traces (no messages when it was cut before it was built), and its window. */
        const asked = (): CallRequest => ({
          msgs: sent?.messages ?? [],
          trace: sent ? breakpointed(meta.trace, sent.breakpoints) : meta.trace,
          ...(prep.omitted.length && { omitted: stripOmittedRawText(prep.omitted) }),
          ...(meta.wireError && { wireError: meta.wireError }),
          ...(input.window && { window: input.window }),
          ...deliveryMeta(delivery, req),
          ...(sent?.off && { cache: "off" as const }),
        })
        let text = ""
        let finished = false
        let reported = false
        const report = (e: CapabilityTraceEvent) => Effect.suspend(() => ((reported = true), emit(e)))
        const landed = (out: unknown, usage: Usage) =>
          report({
            kind: "call",
            phase: "narrate",
            ...asked(),
            out,
            usage,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
          })
        const streaming = Effect.gen(function* () {
          const { parts, reply } = yield* streamed(M, msgs, {
            ...opts,
            ...delivery,
            ...(req.wrap && { wrapped: true }),
            onSend: (s) => void (sent ??= s),
          })
          yield* Stream.runForEach(parts, (part) => {
            if (part.type === "text-delta") text += part.text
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
        const failing = (e: ModelError, got: { out?: unknown; usage?: Usage }) =>
          report(failedCall("narrate", model, t0, e, asked(), got))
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
          const where = done.text.length > 0 ? `output cut off after ${done.text.length} chars` : "output blocked empty"
          const error = upstreamOutputError(`${contentFilterMessage("narrate", done.rawFinishReason)}: ${where}`, model)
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
          const finish = done.rawFinishReason ? `${done.finishReason} (${done.rawFinishReason})` : done.finishReason
          const detail = done.parts.some((p) => p.type === "reasoning" && p.text.length > 0)
            ? "reasoning returned with no prose"
            : "0 prose chars"
          const error = upstreamOutputError(`empty reply from upstream (finishReason: ${finish}; ${detail})`, model)
          yield* failing(error, extra)
          return { parts: done.parts, text: done.text, error }
        }
        yield* landed(done.text, done.usage)
        return { parts: done.parts, text: done.text, finishReason: done.finishReason }
      })
    const worn = M.hat === undefined ? undefined : router.hat(M.hat)
    const prep = assembleNarrate({
      ...prompt,
      hat: worn,
      wire: {
        format: M.format,
        prefill: M.prefill,
        reasoningBack: M.reasoningBack,
      },
    })
    const delivery = narrativeDelivery(worn, prep)
    const trace = stripTraceRawText(prep.traces)
    const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
    const first = yield* segment(prep.messages, delivery, prep, {
      trace,
      ...(prep.wireError && { wireError: prep.wireError }),
    })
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

export const narrateOp = /* @__PURE__ */ defineOp({
  name: "narrate",
  title: "Narrate a scene",
  description: "Generate and stream scene prose from the supplied turn context.",
  input: NarrateInput,
  output: NarrateOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeNarrate,
  streams: true,
})
