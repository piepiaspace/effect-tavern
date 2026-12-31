// How a role's prose is written, whatever its work: in one streamed request (`writeProse`), or delivered at the end of a
// loop that looked things up first (`deliverProse`). A Stop halts the stream and keeps what it wrote; a `length` finish
// is asked to go on, as often as the role says, with the partial as a trailing assistant message, when the connection
// declares `prefill`; prose cut off upstream stands, marked truncated. Narrate and a role run alone (agent.ts) both
// write through here.
import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import {
  contentFilterMessage,
  streamed,
  upstreamOutputError,
  type CallOptions,
  type Message,
  type Model,
} from "@effect-tavern/provider/src/call.ts"
import { ModelError, readFault, type Fault, type Usage } from "@effect-tavern/provider/src/fault.ts"
import type { ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Schema, Stream } from "effect"
import { loopBudget, type PreparedInvocation } from "../agents/index.ts"
import { boundStepInput, type WindowView } from "../budget.ts"
import type { Hat } from "../fragment.ts"
import { textOf as proseOf, type Turn } from "../journal.ts"
import type { LoopHold } from "../pipeline/agent-call.ts"
import { failedCall, NO_USAGE, nameOf, type CallRequest } from "../pipeline/calls.ts"
import type { ProseStatus } from "../stage-state.ts"
import type { MessageTrace, WireErrorInfo } from "../trace.ts"
import {
  ModelRouter,
  TraceSinkRef,
  TurnSignalRef,
  type CallAbout,
  type CapabilityTraceEvent,
  type ModelFailure,
  type ModelRouteSlot,
} from "./env.ts"
import type { NarrateDocument } from "./prompt.ts"
import { breakpointed, stripOmittedRawText, stripTraceRawText } from "./prompt-parts.ts"

/** What a role wrote: prose that ended, was stopped, or was cut off upstream (with the fault that cut it), or nothing
 *  (stopped before a character). A failure before any prose fails the writing itself. */
export type Written =
  | {
      readonly kind: "prose"
      readonly parts: Turn["reply"]
      readonly proseStatus: Extract<ProseStatus, "generated" | "stopped" | "truncated">
      readonly fault?: Fault
    }
  | { readonly kind: "none" }

/** One piece of prose to write: the role's work as it was opened, the model it runs on, and the document it reads. */
export interface Writing {
  readonly slot: ModelRouteSlot
  readonly invocation: Pick<PreparedInvocation, "run" | "hat" | "contract">
  readonly resolved: Model
  readonly about: {
    readonly agent: NonNullable<CallAbout["agent"]>
    readonly call: Pick<CallOptions, "timeout" | "maxOutputTokens">
  }
  readonly document: NarrateDocument
  /** The window a story's history was cut to, which its call carries. */
  readonly window?: WindowView | undefined
}

/** The call options a request's hat asks for: the delivery tool as request.ts resolved it. */
const deliveryOf = (hat: Hat | undefined, req: Pick<NarrateDocument, "tool">) =>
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
  delivery: ReturnType<typeof deliveryOf>,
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

export const writeProse = ({
  slot,
  invocation,
  resolved: M,
  about,
  document: doc,
  window,
}: Writing): Effect.Effect<Written, ModelFailure> =>
  Effect.gen(function* () {
    const { emit } = yield* TraceSinkRef
    const signal = yield* TurnSignalRef
    const opts = { ...about.call, name: slot }
    const { completion } = invocation.contract
    const attempts = completion.kind === "prose" && M.prefill ? (completion.continuation?.attempts ?? 0) : 0
    const model = nameOf(M.model)
    /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
     *  (a value here: prose written before it stands). Its call is reported however it ends. */
    const segment = (
      msgs: Message[],
      delivery: ReturnType<typeof deliveryOf>,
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
          ...(doc.omitted.length && { omitted: stripOmittedRawText(doc.omitted) }),
          ...(meta.wireError && { wireError: meta.wireError }),
          ...(window && { window }),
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
            phase: slot,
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
          report({ ...failedCall(slot, model, t0, e, asked(), got), agent: about.agent })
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
          const error = upstreamOutputError(
            `${contentFilterMessage(about.agent.work, done.rawFinishReason)}: ${where}`,
            model,
          )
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
    const delivery = deliveryOf(invocation.hat, doc)
    const trace = stripTraceRawText(doc.traces)
    const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
    type Parts = Extract<Written, { kind: "prose" }>["parts"]
    const byWriter = (p: Parts[number]): Parts[number] =>
      p.type === "reasoning" && model !== undefined ? { ...p, writer: { format: M.format, model } } : p
    /** The prose from `text` on (each cut-off segment is the next one's prefix), `left` more times at most. */
    const write = (written: Parts, text: string, left: number): Effect.Effect<Written, ModelFailure> =>
      Effect.gen(function* () {
        const resuming = text !== ""
        if (resuming) yield* emit({ kind: "stage", phase: slot }) // the same draft goes on: no target
        const request = resuming ? resumed(doc.messages, trace, text) : { messages: doc.messages, trace }
        const next = yield* segment(
          request.messages,
          delivery,
          doc,
          {
            trace: request.trace,
            ...(!resuming && doc.wireError && { wireError: doc.wireError }),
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

const DeliverProseInput = /* @__PURE__ */ (() => Schema.Struct({ text: Schema.String.check(Schema.isNonEmpty()) }))()

/** The tool a loop's prose is delivered through. */
export const DELIVER_TOOL = "deliver"

export const deliverProse = (
  { slot, invocation, about, resolved, document: doc, window }: Writing,
  {
    tools,
    defaults,
    loop,
  }: {
    readonly tools: Readonly<Record<string, LoopTool>>
    /** What the loop runs under where the work declares nothing of its own. */
    readonly defaults: ToolLoopBudget & { readonly maxSteps: number }
    readonly loop?: LoopHold
  },
): Effect.Effect<Written, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const { emit } = yield* TraceSinkRef
    const budget = boundStepInput(loopBudget(invocation.contract, defaults), resolved)
    let text = ""
    const deliver = loopTool(
      DeliverProseInput,
      "Deliver the complete final scene in text. Only this tool writes prose to the reader.",
      async () => ({ ok: true, value: { delivered: true } }),
    )
    const run = yield* Effect.result(
      invocation.run(
        router.native(
          slot,
          () => doc.messages,
          {
            tools: { ...tools, [DELIVER_TOOL]: deliver },
            completion: {
              kind: "tool",
              tool: DELIVER_TOOL,
              explorationSteps: budget.maxSteps - 1,
              streamTextField: "text",
            },
            budget,
            call: { name: slot },
            ...loop,
          },
          {
            ...about,
            resolved,
            narration: {
              trace: stripTraceRawText(doc.traces),
              omitted: doc.omitted,
              window,
              deliveredText: () => text,
              onText: (chunk) => {
                text += chunk
                return emit({ kind: "delta", part: { type: "text-delta", id: DELIVER_TOOL, text: chunk } })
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
        message: `${about.agent.work} agent did not deliver prose (${outcome.status === "budget_exhausted" ? outcome.reason : outcome.status})`,
      })
    return { kind: "prose", parts, proseStatus: outcome.status === "completed" ? "generated" : "truncated" }
  })
