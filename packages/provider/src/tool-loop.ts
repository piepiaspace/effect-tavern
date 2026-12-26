// The tool loop (#352): the one execution core of every multi-step native tool run, RP's offstage stages and free chat
// alike. Each step is one streamed request (tool-step.ts; tool-deliver.ts when a hat delivers the reply through its own
// tool); the loop tells what streams, runs the calls the model made in order (who may run one is the tool's own to say,
// a refusal its result coded `denied`), and reads every result back to the model in the next request. Tools operate
// on caller-owned staging; completion validates that staging but never commits it: persistence belongs to the runtime.
import type { ToolSet } from "ai"
import { Effect, Option, Queue, Stream } from "effect"
import { cacheFor, zoned, zoneOf } from "./cache.ts"
import {
  contentFilterMessage,
  effectiveOptions,
  upstreamOutputError,
  wireForModel,
  type Message,
  type Model,
} from "./call.ts"
import { checkedResult, inputGuard } from "./tool-budget.ts"
import type { Usage } from "./fault.ts"
import { checkProtocolCompatibility, ProtocolConflict } from "./protocol.ts"
import {
  ToolLoopError,
  type BudgetExhaustedReason,
  type LoopStep,
  type ToolLoopOptions,
  type StepCall,
  type ToolCallRequest,
  type ToolCallStatus,
  type ToolLoopEvent,
  type ToolLoopOutcome,
  type ToolTrace,
} from "./tool-events.ts"
import { deliveredStep, streamingDelivery } from "./tool-deliver.ts"
import { streamStep, type StepEvent, type StepToolCall, type Streamed } from "./tool-step.ts"
import { toolCallStatus, toolResultOutput, type ToolResult } from "./tool-result.ts"
import { runTool, startToolTimer } from "./tools.ts"

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const error = (code: string, message: string): ToolResult => ({ ok: false, code, message })
// Canonical keys make retries insensitive to JSON object member order.
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
const copy = <T>(value: T): T => structuredClone(value)

/** The run as a stream of its events, ending on `done`. Interrupting it aborts the request in flight; it never stalls on
 *  a tool, an approval or a stopped stream. Each run gets a fresh result cache. */
export const runToolLoop = (
  model: Model,
  initial: readonly Message[],
  options: ToolLoopOptions,
): Stream.Stream<ToolLoopEvent, ToolLoopError> =>
  Stream.callback<ToolLoopEvent, ToolLoopError>(
    (queue) =>
      loop(model, initial, options, (event) => void Queue.offerUnsafe(queue, event)).pipe(
        Effect.matchCause({
          onSuccess: (outcome) => {
            Queue.offerUnsafe(queue, { kind: "done", outcome })
            Queue.endUnsafe(queue)
          },
          onFailure: (cause) => void Queue.failCauseUnsafe(queue, cause),
        }),
      ),
    { bufferSize: Infinity },
  )

/** The outcome a run's stream ends on, each event handed to `onEvent` on the way. */
export const drainToolLoop = (
  events: Stream.Stream<ToolLoopEvent, ToolLoopError>,
  onEvent?: (event: ToolLoopEvent) => void,
): Effect.Effect<ToolLoopOutcome, ToolLoopError> =>
  Effect.suspend(() => {
    let outcome: ToolLoopOutcome | undefined
    return events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          onEvent?.(event)
          if (event.kind === "done") outcome = event.outcome
        }),
      ),
      // a run's stream ends on its done or fails: a stream that just ends is not one
      Effect.flatMap(() =>
        outcome
          ? Effect.succeed(outcome)
          : Effect.fail(
              new ToolLoopError({
                message: "not a tool loop: its events ended without an outcome",
                trace: [],
                usage: zero(),
              }),
            ),
      ),
    )
  })

const loop = (
  model: Model,
  initial: readonly Message[],
  options: ToolLoopOptions,
  emit: (event: ToolLoopEvent) => void,
): Effect.Effect<ToolLoopOutcome, ToolLoopError> =>
  Effect.suspend(() => {
    const trace: LoopStep[] = []
    const total = zero()
    const { budget, stop } = options
    const completion = options.completion ?? { text: true }
    const names = Object.keys(options.tools)
    const exhausted = (reason: BudgetExhaustedReason): ToolLoopOutcome => ({
      status: "budget_exhausted",
      reason,
      trace,
      usage: total,
    })
    const completed = (value: unknown): ToolLoopOutcome => ({ status: "completed", value, trace, usage: total })
    const stopped = (): ToolLoopOutcome => ({ status: "stopped", trace, usage: total })
    // Calls the model opened that no tool-end closed yet: whatever ends the run closes them, unrun.
    const open = new Map<string, { step: LoopStep; name: string; input?: unknown }>()
    let running: ReturnType<typeof startToolTimer> | undefined
    const close = (step: LoopStep, call: Omit<ToolTrace, "ms" | "waitMs">) => {
      const ran = running?.id === call.toolCallId ? running : undefined
      if (ran) running = undefined
      const t: ToolTrace = { ...call, ...(ran?.elapsed() ?? { ms: 0 }) }
      open.delete(t.toolCallId)
      step.calls.push(t)
      emit({ kind: "tool-end", step: step.index, trace: t })
    }
    const settle = (o?: ToolLoopOutcome) => {
      const why = o?.status === "stopped" ? "the run was stopped" : "the run ended before this call ran"
      for (const [toolCallId, c] of open)
        close(c.step, {
          toolCallId,
          name: c.name,
          input: c.input,
          result: error("aborted", why),
          status: "aborted",
          replayed: false,
        })
    }
    const fail = (cause: unknown) => {
      settle()
      return new ToolLoopError({
        message: cause instanceof Error ? cause.message : String(cause),
        trace,
        usage: total,
        cause,
      })
    }
    // The run's stop as an abort signal for the request in flight and every tool's signal.
    const halt = new AbortController()
    const untilStop = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<Option.Option<A>, E> =>
      stop
        ? Effect.raceFirst(effect.pipe(Effect.map(Option.some)), stop.onStop.pipe(Effect.as(Option.none<A>())))
        : effect.pipe(Effect.map(Option.some))
    const timed = <T>(effect: Effect.Effect<T, ToolLoopError>, ms?: number) =>
      ms !== undefined && Number.isSafeInteger(ms) && ms > 0
        ? effect.pipe(Effect.timeoutOption(ms), Effect.map(Option.getOrElse(() => exhausted("timeout"))))
        : effect
    const attempt = Effect.gen(function* () {
      const { eff, tools } = yield* Effect.try({
        try: () => {
          const eff = effectiveOptions(model, options.call ?? {})
          const conflicts = checkProtocolCompatibility(
            model,
            eff.deliver === "tool" ? { deliver: "tool" } : undefined,
            names,
            eff,
          )
          if (conflicts.length) throw new ProtocolConflict({ conflicts })
          for (const [key, value] of Object.entries(budget))
            if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
              throw new Error(`${key} must be a positive safe integer`)
          if ("tool" in completion && !Object.hasOwn(options.tools, completion.tool))
            throw new Error(`completion tool ${completion.tool} is not declared`)
          const tools: ToolSet | undefined = names.length
            ? Object.fromEntries(
                names.map((name) => [
                  name,
                  { description: options.tools[name].description, inputSchema: options.tools[name].inputSchema },
                ]),
              )
            : undefined
          return { eff, tools }
        },
        catch: fail,
      })
      const checkInput =
        budget.maxStepInputTokens === undefined && budget.maxTotalInputTokens === undefined
          ? undefined
          : yield* Effect.tryPromise({ try: () => inputGuard(budget, tools), catch: fail })
      const modelId = (typeof model.model === "string" ? model.model : model.model.modelId) || undefined
      // The loop's document: the caller's, then each step's reply and tool results. A step's request marks the end of
      // the one before it (what that step wrote, read back now) and its own end (what the next step reads), so a
      // vendor that caches by breakpoint reads the whole prefix every step; the caller's own marks stand before them.
      // The last step marks only the first: no request follows it, so a write at its end would be paid for, never read.
      const history: Message[] = [...initial]
      const maxSteps = budget.maxSteps ?? Infinity
      const last = maxSteps - 1
      let sentEnd = -1
      const marked = (index: number) =>
        history.map((m, i) =>
          i === sentEnd || (index < last && i === history.length - 1) ? zoned(m, zoneOf(m) ?? "prefix") : m,
        )
      // Every step sends the same tools and the same automatic tool choice. The tool definitions open every vendor's
      // cached prefix (and Anthropic keys the messages' cache on tool_choice too), so a last step that dropped its
      // probes or forced its choice would read nothing back, though it carries the whole grown history. A probe's result
      // needs a later request to read it, and the last step has none: there a probe is refused, not run, and the step's
      // own trailing message, after its last breakpoint, says so.
      const terminalTools =
        "tool" in completion ? new Set([completion.tool, completion.also?.tool].filter(Boolean)) : new Set<string>()
      const probes = names.filter((name) => options.tools[name].probe && !terminalTools.has(name))
      const closing: Message[] = probes.length
        ? [
            {
              role: "user",
              content: `This is the last step: ${probes.join(", ")} will not run, since nothing reads a result after it. ${
                "tool" in completion ? `Call ${completion.tool} with your final result.` : "Answer in text."
              }`,
            },
          ]
        : []
      const cache = new Map<string, { signature: string; result: ToolResult; status: ToolCallStatus }>()
      let previousStep: string[] = []
      let identicalSteps = 0
      const ceiling = budget.maxTotalOutputTokens ?? Infinity
      let visible = 0

      type Answered = { result: ToolResult; status: ToolCallStatus; replayed?: boolean }
      /** A call run, cut by a stop; none: the run stopped. Who may run it is the tool's own to say (the runtime's
       *  catalog guard asks and audits inside execute): a refusal is a result coded `denied`. */
      const permitted = (request: ToolCallRequest, index: number) =>
        Effect.gen(function* () {
          emit({ kind: "tool-start", step: index, toolCallId: request.toolCallId })
          const accepted: Array<() => void> = []
          const ran = yield* untilStop(
            runTool(options.tools[request.name], request.input, {
              step: index,
              ...(budget.maxSteps !== undefined && { maxSteps: budget.maxSteps }),
              toolCallId: request.toolCallId,
              signal: halt.signal,
              onAccepted: (apply) => accepted.push(apply),
            }).pipe(Effect.mapError(fail)),
          )
          if (Option.isNone(ran)) return Option.none<Answered>()
          const rewritten = options.rewriteResult
            ? yield* options.rewriteResult(ran.value, request).pipe(Effect.mapError(fail))
            : ran.value
          const result = checkedResult(rewritten, budget.maxToolResultBytes)
          if (result.ok) for (const apply of accepted) apply()
          return Option.some<Answered>({ result, status: toolCallStatus(result) })
        })

      /** The calls of one step, in order, until one ends the run. */
      const runCalls = (step: LoopStep, calls: readonly StepToolCall[], deliveryId?: string) => {
        const index = step.index
        // Re-reading the same asset after a different edit is progress. Compare the whole step, ignoring call IDs.
        const signatures = calls.map((c) => canonical([c.toolName, c.input]))
        const same = signatures.length === previousStep.length && signatures.every((s, i) => s === previousStep[i])
        identicalSteps = same ? identicalSteps + 1 : 1
        previousStep = signatures
        let failedThisStep = false
        let refusedProbe = false
        const runCall = (call: StepToolCall, position: number) =>
          Effect.gen(function* () {
            if (stop?.stopped()) return stopped()
            if (call.providerExecuted)
              return yield* fail(new Error("provider-executed tools are not supported in a tool loop"))
            running = startToolTimer(call.toolCallId, stop?.waitMs)
            const signature = signatures[position]
            const previous = cache.get(call.toolCallId)
            const finish =
              "tool" in completion ? [completion, completion.also].find((c) => c?.tool === call.toolName) : undefined
            if (previous && previous.signature !== signature)
              return yield* fail(new Error(`toolCallId ${call.toolCallId} was reused with different input`))
            const request: ToolCallRequest = {
              step: index,
              toolCallId: call.toolCallId,
              name: call.toolName,
              input: call.input,
            }
            let answered: Answered
            if (deliveryId !== undefined && deliveryId !== call.toolCallId) {
              answered = { result: error("aborted", "Prose delivery already started."), status: "aborted" }
            } else if (finish && failedThisStep) {
              answered = {
                result: error(
                  "completion_blocked",
                  "Completion requires successful preceding calls. Correct the errors and try again.",
                ),
                status: "failed",
              }
            } else if (index === last && probes.includes(call.toolName) && !terminalTools.has(call.toolName)) {
              // a probe only reads: refused, it leaves the work whole, so it does not block a completion after it
              refusedProbe = true
              answered = {
                result: error("last_step", `${call.toolName} does not run on the last step: nothing reads its result.`),
                status: "failed",
              }
            } else if (previous && Object.hasOwn(options.tools, call.toolName)) {
              answered = { result: copy(previous.result), status: previous.status, replayed: true }
            } else if (identicalSteps > (budget.maxIdenticalToolSteps ?? Infinity)) {
              answered = {
                result: error(
                  "doom_loop",
                  "These calls keep repeating. Change the input or answer from the results already available.",
                ),
                status: "failed",
              }
            } else if (call.invalid) {
              answered = {
                result: error(
                  "invalid_tool_call",
                  call.error instanceof Error ? call.error.message : String(call.error),
                ),
                status: "failed",
              }
            } else if (!Object.hasOwn(options.tools, call.toolName)) {
              answered = { result: error("unknown_tool", `Unknown tool: ${call.toolName}`), status: "failed" }
            } else {
              const ran = yield* permitted(request, index)
              if (Option.isNone(ran)) return stopped()
              answered = ran.value
            }
            // Require JSON data and detach from mutable staging before caching or retaining a trace.
            const result = JSON.parse(JSON.stringify(answered.result)) as ToolResult
            if (!result || typeof result.ok !== "boolean")
              return yield* fail(new Error("tool returned an invalid result"))
            if (!previous) cache.set(call.toolCallId, { signature, result: copy(result), status: answered.status })
            failedThisStep ||= !result.ok && !refusedProbe && answered.status !== "aborted"
            refusedProbe = false
            close(step, {
              toolCallId: call.toolCallId,
              name: call.toolName,
              input: copy(call.input),
              result,
              status: answered.status,
              replayed: answered.replayed ?? false,
            })
            history.push({
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  output: toolResultOutput(result),
                },
              ],
            })
            return finish && result.ok && (!finish.when || finish.when(result.value))
              ? completed(result.value)
              : undefined
          })
        let position = 0
        let ended: ToolLoopOutcome | undefined
        return Effect.whileLoop({
          while: () => ended === undefined && position < calls.length,
          body: () => runCall(calls[position], position),
          step: (o) => {
            ended = o
            position++
          },
        }).pipe(Effect.map(() => ended))
      }

      const runStep = (index: number) =>
        Effect.gen(function* () {
          let step: LoopStep | undefined
          const begin = (messages: Message[]) => {
            sentEnd = history.length - 1
            step = { index, messages, calls: [] }
            trace.push(step)
            emit({ kind: "step-start", step: index, messages })
          }
          const delivery =
            "tool" in completion && completion.streamTextField !== undefined
              ? streamingDelivery(completion.tool, completion.streamTextField, (text) =>
                  emit({ kind: "deliver-text", step: index, text }),
                )
              : undefined
          const onEvent = (e: StepEvent) => {
            if (e.kind === "tool-input") open.set(e.toolCallId, { step: step!, name: e.name })
            if (e.kind === "tool-call") open.set(e.toolCallId, { step: step!, name: e.name, input: e.input })
            emit(e)
            delivery?.accept(e)
          }
          const maxOutputTokens = budget.maxOutputTokens ?? eff.maxOutputTokens
          const started = Date.now()
          const request = index === last ? [...marked(index), ...closing] : marked(index)
          const limit = checkInput?.(request, total.input)
          if (limit) return exhausted(limit)
          const streamOwn = Effect.gen(function* () {
            const sent = yield* cacheFor(model, request, options.call)
            const messages = yield* Effect.try({ try: () => wireForModel(model, sent.messages), catch: fail })
            begin(messages)
            return yield* streamStep(
              {
                model,
                step: index,
                messages,
                tools: options.tools,
                call: { ...eff, maxOutputTokens },
              },
              onEvent,
              halt.signal,
            ).pipe(Effect.mapError(fail))
          })
          // a reply the hat delivers through its own tool is one streamed call (call.ts), which no tool shares
          const streamed: Streamed = yield* eff.deliver === "tool"
            ? deliveredStep(
                model,
                index,
                request,
                { ...options.call, ...(maxOutputTokens !== undefined && { maxOutputTokens }) },
                begin,
                onEvent,
                halt.signal,
              ).pipe(Effect.mapError(fail))
            : streamOwn
          const messages = step!.messages
          const used = streamed.usage
          total.input += used.input
          total.output += used.output
          visible += Math.max(0, used.output - (used.reasoning ?? 0))
          total.cacheRead += used.cacheRead
          total.cacheWrite += used.cacheWrite
          if (used.reasoning) total.reasoning = (total.reasoning ?? 0) + used.reasoning
          const call: StepCall = {
            messages,
            response: streamed.response,
            usage: used,
            finishReason: streamed.finishReason,
            ...(streamed.rawFinishReason !== undefined && { rawFinishReason: streamed.rawFinishReason }),
            ms: Date.now() - started,
          }
          step!.response = streamed.response
          step!.usage = used
          step!.finishReason = streamed.finishReason
          step!.ms = call.ms
          emit({ kind: "step-end", step: index, call })
          if (streamed.stopped) return stopped()
          // The SDK answers invalid calls with tool messages of its own; ours replace them, one result per call. The
          // assistant's text, reasoning, signatures and tool-call parts go back untouched.
          history.push(...streamed.response.filter((m) => m.role !== "tool"))
          const reason = streamed.finishReason
          if (reason === "length" || visible > ceiling) return exhausted("output_tokens")
          if (reason !== "stop" && reason !== "tool-calls")
            return yield* fail(
              upstreamOutputError(
                reason === "content-filter"
                  ? contentFilterMessage("reply", streamed.rawFinishReason)
                  : `generation ended with ${reason}`,
                modelId,
                undefined,
                used,
                streamed.text || undefined,
              ),
            )
          const deliveryId = delivery?.id
          if (deliveryId !== undefined && !streamed.toolCalls.some((c) => c.toolCallId === deliveryId))
            return yield* fail(new Error("The delivery tool did not finish its arguments."))
          if (!streamed.toolCalls.length) {
            previousStep = []
            if ("text" in completion) return completed(streamed.text)
            history.push({
              role: "user",
              content: `The stage is incomplete. Call ${completion.tool} to finish after validating all required work.`,
            })
            return undefined
          }
          const outcome = yield* runCalls(step!, streamed.toolCalls, deliveryId)
          if (!outcome && delivery?.started)
            return yield* fail(new Error("Invalid delivery after prose began streaming."))
          return outcome
        })

      let ended: ToolLoopOutcome | undefined
      yield* Effect.whileLoop({
        while: () => ended === undefined && trace.length < maxSteps && visible < ceiling,
        body: () => (stop?.stopped() ? Effect.succeed(stopped()) : timed(runStep(trace.length), budget.stepTimeoutMs)),
        step: (o) => {
          ended = o
        },
      })
      return ended ?? exhausted(trace.length === maxSteps ? "steps" : "output_tokens")
    })
    const run = timed(attempt, budget.timeoutMs).pipe(Effect.tap((o) => Effect.sync(() => settle(o))))
    // a stop aborts what is in flight; the run itself notices and ends stopped, so the watch never wins the race
    return stop
      ? Effect.raceFirst(
          run,
          stop.onStop.pipe(Effect.andThen(Effect.sync(() => halt.abort())), Effect.andThen(Effect.never)),
        )
      : run
  })
