import { loopBudget } from "../agents/index.ts"
import { openWork } from "../story-agents.ts"
import { stageTools } from "../stage-tools/index.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import { observationFields, observeInput } from "./observation.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import { Disclosures } from "./transcript.ts"
import { disclosuresOf } from "../lore-delivery.ts"
import { contextLookup, resourcesAt } from "../context.ts"
// Narrate: the scene's prose, streamed from the narrate model over the narrate document, which its provider compiles
// and reports as sent. A Stop halts the stream and keeps what it wrote; a `length` finish is asked to go on, as
// often as the role says, with the partial as a trailing assistant message, when the connection declares `prefill`; prose cut off upstream stands,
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
import { narratePromptOf, NarratePromptRequest, type NarratePrompt } from "./narrate-request.ts"
import { assembleNarrate, type NarrateDocument } from "./prompt.ts"
import { breakpointed, stripOmittedRawText, stripTraceRawText } from "./prompt-parts.ts"

/** What narrate writes from: the narrate document's materials, as an outside caller hands them in (a card and the
 *  player's rows) or as a story assembled them. The model's hat and wire say are its own. */
export const NarrateInput = NarratePromptRequest.mapFields(({ hat: _hat, wire: _wire, roles: _roles, ...rest }) => ({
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

const NARRATE_BUDGET = {
  maxSteps: 8,
  maxStepInputTokens: 131_072,
  maxTotalInputTokens: 524_288,
}
/** The request again with `text`, the prose so far, for the model to go on from: at the end of the prefill the hat's tail
 *  left open, which it already continues, else in an assistant message of its own. */
const resumed = (
  messages: readonly Message[],
  trace: readonly MessageTrace[],
  text: string,
): { messages: Message[]; trace: MessageTrace[] } => {
  const last = messages.at(-1)
  if (last?.role !== "assistant") {
    const own: MessageTrace = {
      index: messages.length,
      zone: "tail",
      subzone: "continuation",
      role: "assistant",
      wiredRole: "assistant",
      contentKind: "text",
      chars: text.length,
      spans: [],
    }
    return { messages: [...messages, { role: "assistant", content: text }], trace: [...trace, own] }
  }
  const content =
    typeof last.content === "string" ? last.content + text : [...last.content, { type: "text" as const, text }]
  return {
    messages: [...messages.slice(0, -1), { ...last, content }],
    trace: trace.map((t) => (t.index === messages.length - 1 ? { ...t, chars: t.chars + text.length } : t)),
  }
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
    const {
      invocation,
      resolved: M,
      about,
    } = yield* openWork(router, "narrate", {
      slot: "narrate",
      execution: input.execution,
    })
    const prep = assembleNarrate(
      {
        ...prompt,
        wire: { format: M.format, model: nameOf(M.model), prefill: M.prefill, reasoningBack: M.reasoningBack },
      },
      invocation,
    )
    if (invocation.execution === "agent") {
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
      const budget = loopBudget(invocation.contract, NARRATE_BUDGET)
      let text = ""
      const deliver = loopTool(
        DeliverProseInput,
        "Deliver the complete final scene in text. Only this tool writes prose to the reader.",
        async () => ({ ok: true, value: { delivered: true } }),
      )
      const run = yield* Effect.result(
        invocation.run(
          router.native(
            "narrate",
            () => prep.messages,
            {
              tools: { ...stageTools("narrate", view, invocation.capabilities), deliver },
              completion: {
                kind: "tool",
                tool: "deliver",
                explorationSteps: budget.maxSteps - 1,
                streamTextField: "text",
              },
              budget,
              call: { name: "narrate" },
            },
            {
              ...about,
              narration: {
                trace: stripTraceRawText(prep.traces),
                omitted: prep.omitted,
                window: input.window,
                deliveredText: () => text,
                onText: (chunk) => {
                  text += chunk
                  return emit({ kind: "delta", part: { type: "text-delta", id: "deliver", text: chunk } })
                },
              },
            },
          ),
        ),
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
    const opts = { ...about.call, name: "narrate" }
    const { completion } = invocation.contract
    const attempts = completion.kind === "prose" && M.prefill ? (completion.continuation?.attempts ?? 0) : 0
    const model = nameOf(M.model)
    /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
     *  (a value here: prose written before it stands). Its call is reported however it ends. */
    const segment = (
      msgs: Message[],
      delivery: ReturnType<typeof narrativeDelivery>,
      req: Pick<NarrateDocument, "wrap">,
      meta: { trace: readonly MessageTrace[]; wireError?: WireErrorInfo; mayResume: boolean },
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
            agent: about.agent,
            ...asked(),
            out,
            usage,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
          })
        const streaming = Effect.gen(function* () {
          const { parts, reply } = yield* invocation.run(
            streamed(M, msgs, {
              ...opts,
              ...delivery,
              ...(req.wrap && { wrapped: true }),
              onSend: (s) => void (sent ??= s),
            }),
          )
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
          report({ ...failedCall("narrate", model, t0, e, asked(), got), agent: about.agent })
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
        const resumes = meta.mayResume && done.finishReason === "length" && done.text.trim().length > 0
        if (!resumes && !proseOf([...priorParts, ...done.parts]).trim()) {
          const finish = done.rawFinishReason ? `${done.finishReason} (${done.rawFinishReason})` : done.finishReason
          const detail = done.parts.some((p) => p.type === "reasoning" && p.text.length > 0)
            ? "reasoning returned with no prose"
            : "0 prose chars"
          const error = upstreamOutputError(`empty reply from upstream (finishReason: ${finish}; ${detail})`, model)
          yield* failing(error, extra)
          return { parts: done.parts, text: done.text, error }
        }
        yield* landed(done.text, done.usage)
        return { parts: done.parts, text: done.text, resumes }
      })
    const delivery = narrativeDelivery(invocation.hat, prep)
    const trace = stripTraceRawText(prep.traces)
    const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
    type Written = Extract<NarrateOutput, { kind: "prose" }>["parts"]
    const byWriter = (p: Written[number]): Written[number] =>
      p.type === "reasoning" && model !== undefined ? { ...p, writer: { format: M.format, model } } : p
    /** The prose from `text` on (each cut-off segment is the next one's prefix), `left` more times at most. */
    const write = (written: Written, text: string, left: number): Effect.Effect<NarrateOutput, ModelFailure> =>
      Effect.gen(function* () {
        const resuming = text !== ""
        if (resuming) yield* emit({ kind: "stage", phase: "narrate" }) // the same draft goes on: no target
        const request = resuming ? resumed(prep.messages, trace, text) : { messages: prep.messages, trace }
        const next = yield* segment(
          request.messages,
          delivery,
          prep,
          {
            trace: request.trace,
            ...(!resuming && prep.wireError && { wireError: prep.wireError }),
            mayResume: left > 0,
          },
          written,
        )
        const parts = [...written, ...next.parts.map(byWriter)]
        // the salvage: prose written stands, nothing written lands nothing
        if (next.error)
          return blank(parts)
            ? yield* Effect.fail(next.error)
            : { kind: "prose", parts, proseStatus: "truncated", fault: readFault(next.error) }
        if (next.cut) return blank(parts) ? { kind: "none" } : { kind: "prose", parts, proseStatus: "stopped" }
        return next.resumes
          ? yield* write(parts, text + next.text, left - 1)
          : { kind: "prose", parts, proseStatus: "generated" }
      })
    return yield* write([], "", delivery ? 0 : attempts)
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
