import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import {
  blocked,
  readFault,
  type OnExchange,
  object,
  parseJsonText,
  runStageTools,
  text,
  ModelError,
  modelError,
  type Message,
  type Model,
  type Usage,
  type StageEvent,
  type StageOptions,
  type StageOutcome,
  type BoundDecision,
  type Question,
  type Fault,
} from "@effect-tavern/provider"
import { Effect, Result, Schema } from "effect"
import type { State as Paths } from "../cond.ts"
import { staged, type Hat } from "../fragment.ts"
import type { NodeId } from "../ids.ts"
import type { Input, Turn } from "../journal.ts"
import type { Assembly } from "../assembly.ts"
import { prepareHat } from "../preview.ts"
import { request, type Ask } from "../request.ts"
import type { MessageTrace, WireErrorInfo } from "../trace.ts"
import type { Line } from "../decision.ts"
import type { Degraded } from "../stage-state.ts"
import type { BlockedBackoff } from "./backoff.ts"
import type { Emit } from "./events.ts"
import type { Event, Phase } from "../session.ts"

const stoppedError = () => new Error("the run was stopped")

const rawSdk = new WeakMap<object, unknown>()
const unwrapSdk = (m: Model["model"]): unknown => (typeof m === "object" && m !== null ? (rawSdk.get(m) ?? m) : m)

/** Whether two bound models point to the same upstream model/connection (so prefix cache sharing makes sense). */
export const sameModel = (a: Model, b: Model): boolean => {
  if (a.connection !== undefined && b.connection !== undefined) {
    return a.connection === b.connection && nameOf(a.model) === nameOf(b.model)
  }
  if (a.connection === undefined && b.connection === undefined) {
    return unwrapSdk(a.model) === unwrapSdk(b.model)
  }
  return false
}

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
  rawSdk.set(model as object, rawSdk.get(sdk) ?? sdk)
  return { ...M, model: model as typeof sdk }
}
const running = (stopped: () => boolean) =>
  Effect.suspend(() => (stopped() ? Effect.fail(modelError(stoppedError())) : Effect.void))
const unlessStoppedDecision = (D: BoundDecision, stopped: () => boolean): BoundDecision => ({
  ...(D.connection !== undefined && { connection: D.connection }),
  mode: D.mode,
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
/** The `call` a failed call reports before the stream fails: what it asked, nothing back (or any HTTP-200 partial), the fault. */
export const failedCall = (
  phase: Phase,
  msgs: readonly Message[],
  model: string | undefined,
  t0: number,
  e: unknown,
  meta?: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo; out?: unknown; usage?: Usage } & DeliveryMeta,
) => {
  const errMeta = e instanceof ModelError ? e : undefined
  return {
    kind: "call",
    phase,
    msgs,
    out: meta?.out ?? errMeta?.partial,
    usage: meta?.usage ?? errMeta?.usage ?? NO_USAGE,
    at: t0,
    ms: Date.now() - t0,
    ...(model && { model }),
    ...(meta?.trace && { trace: meta.trace }),
    ...(meta?.wireError && { wireError: meta.wireError }),
    ...(meta?.deliver && { deliver: meta.deliver }),
    ...(meta?.tool && { tool: meta.tool }),
    ...(meta?.wrap && { wrap: meta.wrap }),
    ...(meta?.cache && { cache: meta.cache }),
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

/** What a call reports of what it asked. */
type AskMeta = Pick<Extract<Event, { kind: "call" }>, "product" | "asks" | "mode" | "task">
/** What a narrate call under tool delivery reports beside its messages: the tool as sent, and the wrap when it wrapped. */
export type DeliveryMeta = Partial<Pick<Extract<Event, { kind: "call" }>, "deliver" | "tool" | "wrap" | "cache">>
export interface ModelServices {
  model: (phase: Phase, onExchange?: OnExchange) => Model
  decision?: ((onExchange?: OnExchange) => BoundDecision | undefined) | undefined
  hat?: ((id: string) => Hat | undefined) | undefined
}
/** A pass that sends a whole scene (or a slice of it), which a moderated service may refuse for any of it: the turn's
 *  own node, and the branch before it. `asked`: the player asked for this run, bypassing ancestor cooldown (never a
 *  same-node `"blocked"` mark from this turn). `scope: "slice"` probes partial text: never gated by cooldown and never
 *  resets it, but a block marks the node `"blocked"` so remaining full-text probes on this turn skip. */
export interface FullText {
  readonly node: NodeId
  readonly path: readonly Turn[]
  readonly asked?: boolean
  readonly scope?: "full" | "slice"
}
export const callsFor = (
  A: Assembly,
  { model: modelFor, decision: decisionFor, hat }: ModelServices,
  backoff: BlockedBackoff,
) => {
  const card = A.prepared.card
  const layer = () => A.resolved
  // ───────── The document each stage reads (src/request.ts) ─────────
  /** A stage's document: the frame at this state, the input, then the stage's own ask. */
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
  const resolveModel = (phase: Phase, emit: Emit, about?: AskMeta) =>
    configured(() => modelFor(phase, emit.observe(phase))).pipe(
      Effect.tapError((e) => emit({ ...failedCall(phase, [], undefined, Date.now(), e), ...about })),
      Effect.map((M) => unlessStopped(M, emit.stopped)),
    )
  /** Resolves `phase`'s model without recording a fault when absent (for optional probes like warm dreaming). */
  const tryModel = (phase: Phase, emit: Emit, as: Phase = phase) =>
    configured(() => modelFor(phase, emit.observe(as))).pipe(
      Effect.map((M) => unlessStopped(M, emit.stopped)),
      Effect.option,
    )
  // Binding a Decision connection is local. Only decide() sends a request.
  const hasDecision = () => Effect.runSync(configured(() => !!decisionFor?.()).pipe(Effect.orElseSucceed(() => false)))
  const resolveDecision = (phase: Phase, emit: Emit) =>
    Effect.gen(function* () {
      yield* running(emit.stopped)
      const D = yield* configured(() => decisionFor?.(emit.observe(phase, "decision")))
      return D && unlessStoppedDecision(D, emit.stopped)
    })
  const ask = (state: Paths, input: Input, a: Ask) => (M: Model) => {
    const resolved = layer()
    const { frame, tail } = staged(resolved, state)
    const N = resolved.names
    const worn = M.hat === undefined ? undefined : hat?.(M.hat)
    const prepHat = worn ? prepareHat(worn, N) : undefined
    return request(
      {
        hasPlayerCharacter: card.hasPlayerCharacter,
        frame,
        tail,
        input,
      },
      a,
      {
        reasoningBack: M.reasoningBack,
        cache: M.cache,
        ...(prepHat && { hat: prepHat.hat, hatSources: prepHat.sources }),
      },
    )
  }

  // ───────── Calls, each announced before and reported after ─────────
  const obj = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
    emit: Emit,
    phase: Phase,
    schema: S,
    messages: (model: Model) => Message[],
    about?: AskMeta & {
      readonly resolved?: Model
      readonly validate?: (value: S["Type"]) => void
      readonly cache?: "off"
      /** Asked in words, with no response format (`spokenObject`). */
      readonly spoken?: boolean
    },
  ) =>
    Effect.gen(function* () {
      yield* emit({ kind: "stage", phase })
      const t0 = Date.now()
      const { resolved, validate, cache, spoken, ...askAbout } = about ?? {}
      const M = resolved ?? (yield* resolveModel(phase, emit, askAbout))
      const msgs = messages(M)
      // effort and the output ceiling are the bound model entry's own: the harness names neither (an unset one sends
      // nothing), since a thinking model's reasoning counts against any ceiling the harness would pick
      const model = nameOf(M.model)
      const cacheOff = cache === "off" || M.cache === "off" ? ({ cache: "off" as const } as const) : undefined
      const options = {
        name: phase,
        effort: M.effort,
        maxOutputTokens: M.maxOutputTokens,
        ...cacheOff,
      }
      const asked: Effect.Effect<{ readonly value: S["Type"]; readonly usage: Usage }, ModelError> = spoken
        ? spokenObject(M, schema, msgs, options)
        : object(M, schema, msgs, options)
      const r = yield* asked.pipe(
        Effect.tap((result) => Effect.try({ try: () => validate?.(result.value), catch: modelError })),
        Effect.tapError((e) => emit({ ...failedCall(phase, msgs, model, t0, e, cacheOff), ...askAbout })),
        // cut by a Stop or a skip: the call is still the node's, said cancelled
        Effect.onInterrupt(() =>
          emit({
            kind: "call",
            phase,
            msgs,
            ...askAbout,
            out: { status: "cancelled" },
            usage: NO_USAGE,
            at: t0,
            ms: Date.now() - t0,
            ...(model && { model }),
            ...cacheOff,
          }),
        ),
      )
      yield* emit({
        kind: "call",
        phase,
        msgs,
        ...askAbout,
        out: r.value,
        usage: r.usage,
        at: t0,
        ms: Date.now() - t0,
        ...(model && { model }),
        ...cacheOff,
      })
      return r.value
    })

  /** The decision pass of one stage (decision.ts builds the questions): none (`undefined`, no row) when there is no
   *  decision model; otherwise the stage event, the call, and one trace row `{lines, verdict, error?, delivered?}`.
   *  `read` turns the answers into the lines and, when they settle the stage, its value; `undefined` back (a failed
   *  or blocked call, a config that threw, an answer that does not settle) hands the stage to its language model.
   *  A pass runs on a native decision model only, as a pre-check a language model could make itself; `semantic`: the
   *  pass asks what only it can (an author's `judge`, #314), and runs on an `llm` decision model too. A stage that read
   *  the model's mode first hands its resolution over (`decided`). A `fullText` pass of a native model is not sent
   *  while its branch cools down from blocked ones (backoff.ts): its row says so, and the stage goes on as if blocked. */
  const decisionPass = <V>(
    emit: Emit,
    phase: "lookup" | "direct" | "polish" | "record",
    state: string,
    questions: Record<string, Question>,
    read: (
      answers: Readonly<Record<string, unknown>>,
      mode: BoundDecision["mode"],
    ) => { lines: Line[]; value?: V; delivered?: string[] },
    {
      semantic = false,
      decided, // the stage's decision model as it already resolved it, not resolved again
      onUnsettled = "escalate",
      onError,
      fullText,
    }: {
      semantic?: boolean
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
      if ((M?.mode === "llm" && !semantic) || (!M && error === undefined)) return undefined
      const exposed = M?.mode === "native" ? fullText : undefined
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
          if ("error" in r && r.isBlocked) backoff.note(exposed.node, connection, "blocked")
        } else if ("ok" in r || r.isBlocked) {
          backoff.note(exposed.node, connection, "ok" in r ? "passed" : "blocked")
        }
      }
      if ("error" in r) onError?.({ blocked: r.isBlocked, error: r.error })
      const v = "ok" in r && M ? read(r.ok.answers, M.mode) : undefined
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

  /** Native tool stages report the full SDK tool trace, including cancellation and nested decide usage. `settle` reads
   *  the run's outcome once more before it is reported; an outcome it changed says how in `degraded`. */
  const native = (
    emit: Emit,
    phase: "lookup" | "direct" | "record",
    messages: (model: Model) => Message[],
    options: StageOptions,
    about?: AskMeta & {
      readonly extraUsage?: () => Usage
      readonly resolved?: Model
      readonly settle?: (r: StageOutcome) => StageOutcome & { readonly degraded?: Degraded }
    },
  ) =>
    Effect.gen(function* () {
      yield* emit({ kind: "stage", phase })
      const started = Date.now()
      const events: StageEvent[] = []
      let reported = false
      const { extraUsage, resolved, settle, ...askAbout } = about ?? {}
      const M = resolved ?? (yield* resolveModel(phase, emit, askAbout))
      const msgs = messages(M)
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
      const report = (out: object, usage: Usage, fault?: Fault) =>
        Effect.gen(function* () {
          reported = true
          yield* emit({
            kind: "call",
            phase,
            msgs,
            ...askAbout,
            out: { ...out, budget: options.budget },
            usage: sumUsage(usage),
            at: started,
            ms: Date.now() - started,
            ...(model && { model }),
            ...(M.cache === "off" && { cache: "off" as const }),
            ...(fault && { fault }),
          })
        })
      return yield* runStageTools(M, msgs, { ...options, onEvent: (e) => events.push(e) }).pipe(
        Effect.map((r) => settle?.(r) ?? r),
        Effect.tap((r) => report(r, r.usage)),
        Effect.tapError((e) => report({ status: "failed", message: e.message, trace: e.trace }, e.usage, readFault(e))),
        Effect.mapError((e) => new ModelError({ message: e.message, cause: e })),
        Effect.ensuring(
          Effect.suspend(() =>
            reported
              ? Effect.void
              : report({ status: "cancelled", events }, events.findLast((e) => e.kind === "end")?.usage ?? NO_USAGE),
          ),
        ),
      )
    })
  return { ask, resolveModel, tryModel, resolveDecision, hasDecision, obj, native, decisionPass }
}
