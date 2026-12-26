import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import { object, parseJsonText, text, type Message, type Model } from "@effect-tavern/provider/src/call.ts"
import { blocked, type BoundDecision, type Question } from "@effect-tavern/provider/src/decide.ts"
import { narrativeDecoder } from "@effect-tavern/provider/src/deliver.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { ModelError, modelError, readFault, type Fault, type Usage } from "@effect-tavern/provider/src/fault.ts"
import { traceUsage, type LoopStep, type ToolLoopOptions } from "@effect-tavern/provider/src/tool-events.ts"
import { Effect, Result, Schema } from "effect"
import { runAgent, type AgentEvent } from "../agent-core/index.ts"
import { agentCompletion, agentTools, foldAgentEvent, observedStep, plusUsage } from "./agent-call.ts"
import type { Hat } from "../fragment.ts"
import type { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import type { Line } from "../decision.ts"
import type { BlockedBackoff } from "./backoff.ts"
import type { CallEmit } from "./events.ts"
import type { Call, Event, Phase } from "../session.ts"
import type { CallAbout } from "../capabilities/env.ts"

const stoppedError = () => new Error("the run was stopped")

/** `M` refusing every request once `stopped()`: the request never leaves. The refusal fails the stage's call, which
 *  the Stop has already cut (signal.ts `guard` reads a failure after a Stop as the Stop). */
const unlessStopped = (M: Model, stopped: () => boolean): Model => {
  const sdk = M.model
  if (typeof sdk !== "object") return M
  const refuse = () => Promise.reject(stoppedError())
  const generate = sdk.doGenerate.bind(sdk) as (o: unknown) => Promise<unknown>
  const stream = sdk.doStream.bind(sdk) as (o: unknown) => Promise<unknown>
  const model: unknown = Object.assign(Object.create(sdk), {
    doGenerate: (o: unknown) => (stopped() ? refuse() : generate(o)),
    doStream: (o: unknown) => (stopped() ? refuse() : stream(o)),
  })
  return { ...M, model: model as typeof sdk }
}
const running = (stopped: () => boolean) =>
  Effect.suspend(() => (stopped() ? Effect.fail(modelError(stoppedError())) : Effect.void))
const unlessStoppedDecision = (D: BoundDecision, stopped: () => boolean): BoundDecision => ({
  ...(D.connection !== undefined && { connection: D.connection }),
  modelId: D.modelId,
  decide: (state, questions, options) =>
    running(stopped).pipe(Effect.andThen(() => D.decide(state, questions, options))),
})
/** A stage's decision model as `resolveDecision` read it: none, one, or why there could be none. */
export type Decided = Result.Result<BoundDecision | undefined, NoModel | ConnectionError | ModelError>
export const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
/** A model's own id (ai-sdk's `modelId`), for the call's report; none when it carries none. */
export const nameOf = (m: unknown): string | undefined => {
  const id = typeof m === "object" && m !== null ? (m as { modelId?: unknown }).modelId : m
  return typeof id === "string" && id ? id : undefined
}
/** What a call reports of the request it made, one object on every outcome (landed, failed, refused, cut): its
 *  messages as sent and what rides them (a narrate call's traces, delivery tool, wrap and window). */
export type CallRequest = Pick<Call, "msgs"> &
  Partial<Pick<Call, "trace" | "wireError" | "deliver" | "tool" | "wrap" | "cache" | "window">>
/** The `call` a failed call reports before the stream fails: its request whole, nothing back (or any HTTP-200
 *  partial, `got`), the fault. */
export const failedCall = (
  phase: Phase,
  model: string | undefined,
  t0: number,
  e: unknown,
  asked: CallRequest = { msgs: [] },
  got: { readonly out?: unknown; readonly usage?: Usage } = {},
): Call => {
  const errMeta = e instanceof ModelError ? e : undefined
  return {
    kind: "call",
    phase,
    ...asked,
    out: got.out ?? errMeta?.partial,
    usage: got.usage ?? errMeta?.usage ?? NO_USAGE,
    at: t0,
    ms: Date.now() - t0,
    ...(model && { model }),
    fault: readFault(e),
  } satisfies Event
}

/** `object` asked in words alone: no response format and no tool, so the request is the model's prose request with more
 *  said at its end, and an upstream that caches by prefix reads the one it already has. */
const spokenObject = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  M: Model,
  schema: S,
  msgs: readonly Message[],
  o: Parameters<typeof text>[2],
) =>
  text(M, msgs, o).pipe(
    Effect.flatMap((r) =>
      Effect.tryPromise({
        try: async () => ({
          value: await Schema.decodeUnknownPromise(schema)(parseJsonText(r.text)),
          usage: r.usage,
        }),
        catch: (cause) => {
          const message = `the reply is not the JSON asked for (finishReason: ${r.finishReason})`
          const model = nameOf(M.model)
          return new ModelError({
            message,
            cause,
            fault: { code: "upstream", status: 200, ...(model && { model }), message },
            usage: r.usage,
            ...(r.text && { partial: r.text }),
          })
        },
      }),
    ),
  )

/** What a call reports of what it sent: its first request as the provider compiled it (provider cache.ts `onSend`), a
 *  loop's later steps being in its trace, and `cache: "off"` when that request writes no cache; nothing when the call
 *  was cut before its request was built. */
const sendingOf = () => {
  let first: CompiledCache | undefined
  return {
    onSend: (sent: CompiledCache) => void (first ??= sent),
    sent: (): { msgs: readonly Message[]; cache?: "off" } => ({
      msgs: first?.messages ?? [],
      ...(first?.off && { cache: "off" as const }),
    }),
  }
}

export interface ModelServices {
  model: (phase: Phase, onExchange?: OnExchange) => Model
  decision?: ((onExchange?: OnExchange) => BoundDecision | undefined) | undefined
  hat?: ((id: string) => Hat | undefined) | undefined
}
/** A pass that sends a whole scene (or a slice of it), which a moderated service may refuse for any of it: the turn's
 *  own node, and the branch before it. `asked`: the player asked for this run, bypassing ancestor cooldown (never a
 *  same-node block from this turn). `scope: "slice"` probes partial text: never gated by cooldown and never resets or
 *  extends it, but a block halts remaining full-text probes on this turn. */
export interface FullText {
  readonly node: NodeId
  readonly path: readonly Turn[]
  readonly asked?: boolean
  readonly scope?: "full" | "slice"
}
/** The calls of a story or of a capability run alone, on the models `ModelServices` binds. */
export const callsFor = ({ model: modelFor, decision: decisionFor, hat }: ModelServices, backoff: BlockedBackoff) => {
  const configured = <A>(read: () => A) =>
    Effect.try({
      try: read,
      catch: (cause) => {
        if (cause instanceof NoModel || cause instanceof ConnectionError) return cause
        throw cause
      },
    })
  /** A stage's model, which sends no request once the run is stopped: a stage cut by a Stop can be on its way to
   *  its call (a record starting beside a theater) when the Stop lands, and the call never leaves. */
  const resolveModel = (phase: Phase, emit: CallEmit, about?: CallAbout) =>
    configured(() => modelFor(phase, emit.observe(phase))).pipe(
      Effect.tapError((e) => emit({ ...failedCall(phase, undefined, Date.now(), e), ...about })),
      Effect.map((M) => unlessStopped(M, emit.stopped)),
    )
  // Binding a Decision connection is local. Only decide() sends a request.
  const hasDecision = () => Effect.runSync(configured(() => !!decisionFor?.()).pipe(Effect.orElseSucceed(() => false)))
  const resolveDecision = (phase: Phase, emit: CallEmit) =>
    Effect.gen(function* () {
      yield* running(emit.stopped)
      const D = yield* configured(() => decisionFor?.(emit.observe(phase, "decision")))
      return D && unlessStoppedDecision(D, emit.stopped)
    })
  // ───────── Calls, each announced before and reported after ─────────
  const obj = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
    emit: CallEmit,
    phase: Phase,
    schema: S,
    messages: (model: Model) => Message[],
    about?: CallAbout & {
      readonly resolved?: Model
      readonly validate?: (value: S["Type"]) => void
      /** Asked in words, with no response format (`spokenObject`). */
      readonly spoken?: boolean
    },
  ) =>
    Effect.gen(function* () {
      yield* emit({ kind: "stage", phase })
      const t0 = Date.now()
      const { resolved, validate, spoken, ...askAbout } = about ?? {}
      const M = resolved ?? (yield* resolveModel(phase, emit, askAbout))
      // effort and the output cap are the bound model entry's own (provider call.ts `effectiveOptions`): the harness
      // names neither (an unset one sends nothing), since a thinking model's reasoning counts against any cap it picked
      const model = nameOf(M.model)
      const sending = sendingOf()
      const options = { name: phase, onSend: sending.onSend }
      const asked: Effect.Effect<{ readonly value: S["Type"]; readonly usage: Usage }, ModelError> = spoken
        ? spokenObject(M, schema, messages(M), options)
        : object(M, schema, messages(M), options)
      const r = yield* asked.pipe(
        Effect.tap((result) => Effect.try({ try: () => validate?.(result.value), catch: modelError })),
        Effect.tapError((e) => emit({ ...failedCall(phase, model, t0, e, sending.sent()), ...askAbout })),
        // cut by a Stop or a skip: the call is still the node's, said cancelled
        Effect.onInterrupt(() =>
          emit({
            kind: "call",
            phase,
            ...sending.sent(),
            ...askAbout,
            out: { status: "cancelled" },
            usage: NO_USAGE,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
          }),
        ),
      )
      yield* emit({
        kind: "call",
        phase,
        ...sending.sent(),
        ...askAbout,
        out: r.value,
        usage: r.usage,
        at: t0,
        ms: Date.now() - t0,
        ...(model && { model }),
      })
      return r.value
    })
  /** Decision pass. `read` maps answers to lines, a settled value, or fallback. Full-text passes pause while their
   *  branch cools down from blocked calls. */
  const decisionPass = <V>(
    emit: CallEmit,
    phase: "lookup" | "direct" | "polish" | "record",
    state: string,
    questions: Record<string, Question>,
    read: (answers: Readonly<Record<string, unknown>>) => {
      lines: Line[]
      value?: V
      delivered?: string[]
      fallback?: string[]
    },
    {
      decided, // the stage's decision model as it already resolved it, not resolved again
      onUnsettled = "escalate",
      onError,
      fullText,
    }: {
      decided?: Decided
      onUnsettled?: "escalate" | "skip"
      onError?: (info: { readonly blocked: boolean; readonly error: string }) => void
      fullText?: FullText | undefined
    } = {},
  ) =>
    Effect.gen(function* () {
      const active = running(emit.stopped)
      const config = decided ?? (yield* Effect.result(resolveDecision(phase, emit)))
      yield* active
      const M = config._tag === "Success" ? config.success : undefined
      const error = config._tag === "Failure" ? config.failure.message : undefined
      const fault = config._tag === "Failure" ? readFault(config.failure) : undefined
      if (!M && error === undefined) return undefined
      const exposed = M ? fullText : undefined
      const isSlice = exposed?.scope === "slice"
      const connection = JSON.stringify([M?.connection, M?.modelId])
      const t0 = Date.now()
      if (M && exposed && !isSlice && backoff.cooling(exposed, connection)) {
        const skipped = "backoff:blocked"
        backoff.note(exposed.node, connection, "skipped")
        onError?.({ blocked: true, error: skipped })
        yield* emit({
          kind: "call",
          phase,
          via: "decision",
          msgs: [],
          out: { lines: [], verdict: onUnsettled, error: skipped },
          usage: NO_USAGE,
          at: t0,
          ms: 0,
          model: M.modelId,
        })
        return undefined
      }
      yield* emit({ kind: "stage", phase })
      const r = M
        ? yield* M.decide(state, questions, { maxRetries: 0 }).pipe(
            Effect.match({
              onSuccess: (ok) => ({ ok }),
              onFailure: (e) => {
                const reason = blocked(e)
                return {
                  error: reason ? `blocked:${reason}` : e.message,
                  isBlocked: Boolean(reason),
                  fault: readFault(e),
                }
              },
            }),
          )
        : { error: error ?? "", isBlocked: false, fault }
      yield* active
      if (exposed) {
        if (isSlice) {
          if ("error" in r && r.isBlocked) backoff.halt(exposed.node, connection)
        } else if ("ok" in r || r.isBlocked) {
          backoff.note(exposed.node, connection, "ok" in r ? "passed" : "blocked")
        }
      }
      if ("error" in r) onError?.({ blocked: r.isBlocked, error: r.error })
      const v = "ok" in r && M ? read(r.ok.answers) : undefined
      const model = M?.modelId
      yield* emit({
        kind: "call",
        phase,
        via: "decision",
        msgs: [{ role: "user", content: state }],
        out: {
          lines: v?.lines ?? [],
          verdict: v?.value !== undefined ? "pass" : onUnsettled,
          ...("error" in r && { error: r.error }),
          ...(v?.delivered && { delivered: v.delivered }),
          ...(v?.fallback && { fallback: v.fallback }),
        },
        usage: "ok" in r ? r.ok.usage : NO_USAGE,
        at: t0,
        ms: Date.now() - t0,
        ...(model && { model }),
        ...("fault" in r && r.fault && { fault: r.fault }),
      })
      yield* active
      return v?.value
    })

  /** Native tool stages report the full SDK tool trace, including cancellation and nested decide usage. */
  const native = (
    emit: CallEmit,
    phase: Phase,
    messages: (model: Model) => Message[],
    options: ToolLoopOptions,
    about?: CallAbout & {
      readonly narration?: Pick<CallRequest, "trace" | "window"> & {
        readonly deliveredText: () => string
        readonly onText: (text: string) => Effect.Effect<void>
      }
      readonly extraUsage?: () => Usage
      readonly resolved?: Model
    },
  ) =>
    Effect.gen(function* () {
      if (!about?.narration) yield* emit({ kind: "stage", phase })
      const started = Date.now()
      const trace: LoopStep[] = []
      let reported = false
      const { narration, extraUsage, resolved, ...askAbout } = about ?? {}
      const M = resolved ?? (yield* resolveModel(phase, emit, askAbout))
      const sending = sendingOf()
      const model = nameOf(M.model)
      const sumUsage = (u: Usage): Usage => {
        const extra = extraUsage?.()
        if (!extra) return u
        const reasoning = (u.reasoning ?? 0) + (extra.reasoning ?? 0)
        return {
          input: u.input + extra.input,
          output: u.output + extra.output,
          cacheRead: u.cacheRead + extra.cacheRead,
          cacheWrite: u.cacheWrite + extra.cacheWrite,
          ...(reasoning ? { reasoning } : {}),
        }
      }
      const report = <A extends { status: string }>(out: A, usage: Usage, fault?: Fault) =>
        Effect.gen(function* () {
          reported = true
          const messages = [...(narration?.trace ?? [])]
          for (const step of trace)
            for (const call of step.calls) {
              if (!call.name.startsWith("mcp__") || !call.result.detail) continue
              const external = call.result.detail as NonNullable<import("../trace.ts").MessageTrace["external"]>
              messages.push({
                index: messages.length,
                zone: "turn",
                subzone: "context",
                role: "tool",
                contentKind: "text",
                chars: 0,
                spans: [],
                external,
              })
            }
          const deliveredText = out.status !== "completed" && narration?.deliveredText()
          yield* emit({
            kind: "call",
            phase,
            ...sending.sent(),
            ...askAbout,
            execution: "agent",
            ...(narration && { window: narration.window }),
            ...(messages.length && { trace: messages }),
            out: { ...out, ...(deliveredText && deliveredText.trim() && { deliveredText }), budget: options.budget },
            usage: sumUsage(usage),
            at: started,
            ms: Date.now() - started,
            ...(model && { model }),
            ...(fault && { fault }),
          })
        })
      const sentByStep: CompiledCache[] = []
      const toolStarted = new Map<string, number>()
      const stepStarted = new Map<number, number>()
      const complete = options.completion && "tool" in options.completion ? options.completion : undefined
      const streamedField = complete?.streamTextField
      const decodeDelivery = streamedField ? narrativeDecoder(streamedField) : undefined
      let deliveryCall: string | undefined
      const context = yield* Effect.context<never>()
      const completion = agentCompletion(options)
      const sendDelivered = (chunk: string) => {
        if (chunk && narration) Effect.runSyncWith(context)(narration.onText(chunk))
      }
      const onEvent = (event: AgentEvent) => {
        if (event.kind === "tool-input" && event.name === complete?.tool && streamedField)
          deliveryCall ??= event.toolCallId
        if (event.kind === "tool-input-delta") {
          if (event.toolCallId === deliveryCall && decodeDelivery) sendDelivered(decodeDelivery(event.delta))
          return
        }
        if (event.kind === "tool-call" && event.toolCallId === deliveryCall && streamedField) {
          const whole =
            event.input && typeof event.input === "object" ? Reflect.get(event.input, streamedField) : undefined
          const delivered = narration?.deliveredText() ?? ""
          if (typeof whole === "string" && whole.startsWith(delivered)) sendDelivered(whole.slice(delivered.length))
        }
        if (event.kind === "tool-start") toolStarted.set(event.toolCallId, Date.now())
        foldAgentEvent(event, trace, sentByStep, toolStarted, stepStarted)
        if (event.kind === "step-end") {
          const step = trace.find((item) => item.index === event.step)
          const sent = sentByStep[event.step]
          if (step && sent) step.messages = [...sent.messages]
        }
      }
      const signal = new AbortController()
      if (options.stop?.stopped()) signal.abort()
      const { hat: _hat, ...agentModel } = M
      const agent = runAgent({
        snapshot: {
          role: options.call?.name ?? phase,
          model: agentModel,
          messages: messages(M),
          tools: agentTools(options.tools),
          call: options.call ?? {},
          cacheKey: {
            toolChoice: "auto",
            ...(options.budget.maxOutputTokens !== undefined && { maxOutputTokens: options.budget.maxOutputTokens }),
            ...(options.call?.effort !== undefined && { effort: options.call.effort }),
          },
          completion,
          budget: options.budget,
        },
        step: observedStep((index, sent) => {
          sentByStep[index] = sent
          sending.onSend(sent)
        }, options.budget.maxSteps),
        onEvent,
        signal: signal.signal,
      })
      const stop = options.stop
      const driven = stop
        ? Effect.scoped(
            Effect.forkScoped(stop.onStop.pipe(Effect.tap(() => Effect.sync(() => signal.abort())))).pipe(
              Effect.andThen(agent),
            ),
          )
        : agent
      return yield* driven.pipe(
        Effect.tap((outcome) => {
          for (const step of trace) {
            const sent = sentByStep[step.index]
            if (sent) step.messages = [...sent.messages]
          }
          return report(
            {
              status: outcome.status === "stopped" ? (narration ? "stopped" : "cancelled") : outcome.status,
              ...(outcome.status === "completed" && { value: outcome.value }),
              ...(outcome.status === "budget_exhausted" && { reason: outcome.reason }),
              ...(outcome.status === "suspended" && { checkpoint: outcome.checkpoint }),
              trace,
            },
            traceUsage(trace),
          )
        }),
        Effect.tapError((error) =>
          report(
            { status: "failed", message: error instanceof Error ? error.message : String(error), trace },
            error instanceof ModelError && error.usage ? plusUsage(traceUsage(trace), error.usage) : traceUsage(trace),
            readFault(error),
          ),
        ),
        Effect.mapError(
          (error) => new ModelError({ message: error instanceof Error ? error.message : String(error), cause: error }),
        ),
        Effect.ensuring(
          Effect.suspend(() => (reported ? Effect.void : report({ status: "cancelled", trace }, traceUsage(trace)))),
        ),
        Effect.map((outcome) => ({ ...outcome, trace, usage: traceUsage(trace) })),
      )
    })
  /** A connection's hat by id, as the request that wears it reads it. */
  const hatOf = (id: string): Hat | undefined => hat?.(id)
  return { resolveModel, resolveDecision, hasDecision, hatOf, obj, native, decisionPass }
}
