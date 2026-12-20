// A tool loop's one step when the hat delivers the reply through its own tool (call.ts `deliver: "tool"`): the streamed
// call that already knows that delivery (the tool's text decoded as it streams, a choice the model broke, a signature
// on the call instead of the thought), told as the loop's step events. No tool shares such a request
// (protocol.ts `hat-deliver-tools`), so it is the run's only step. A stop aborts the request and the step ends on what
// had streamed.
import { Effect, Stream } from "effect"
import type { CompiledCache } from "./cache.ts"
import { streamed, wireForModel, type CallOptions, type Message, type Model } from "./call.ts"
import { cut, ZERO, type Live, type ProviderOptions, type StepEvent, type Streamed } from "./tool-step.ts"

export const deliveredStep = (
  model: Model,
  step: number,
  messages: readonly Message[],
  call: CallOptions,
  /** The request as it left, before anything streams back. */
  begin: (messages: Message[]) => void,
  emit: (event: StepEvent) => void,
  halt: AbortSignal,
): Effect.Effect<Streamed, unknown> =>
  Effect.gen(function* () {
    let sent: CompiledCache | undefined
    const s = yield* streamed(model, messages, {
      ...call,
      onSend: (compiled) => {
        sent ??= compiled
        call.onSend?.(compiled)
      },
    })
    begin(wireForModel(model, sent?.messages ?? messages))
    if (halt.aborted)
      return { stopped: true, response: [], toolCalls: [], finishReason: "stopped", usage: ZERO, text: "" }
    const parts: Live[] = []
    const at = new Map<string, number>()
    let text = ""
    const part = (id: string, open: Live) => at.get(id) ?? (at.set(id, parts.push(open) - 1), parts.length - 1)
    const halted = Effect.callback<void>((resume) => {
      if (halt.aborted) return resume(Effect.void)
      halt.addEventListener("abort", () => resume(Effect.void), { once: true })
    })
    yield* Stream.runForEach(s.parts.pipe(Stream.interruptWhen(halted)), (p) =>
      Effect.sync(() => {
        if (p.type === "text-delta" && p.text) {
          const i = part(p.id, { type: "text", text: "" })
          ;(parts[i] as Extract<Live, { type: "text" }>).text += p.text
          text += p.text
          emit({ kind: "text", step, part: i, text: p.text })
        } else if (p.type === "reasoning-start" || p.type === "reasoning-delta" || p.type === "reasoning-end") {
          const delta = p.type === "reasoning-delta" ? p.text : ""
          const meta = p.providerMetadata as ProviderOptions | undefined
          if (!delta && !meta) return
          const i = part(p.id, { type: "reasoning", text: "" })
          const r = parts[i] as Extract<Live, { type: "reasoning" }>
          r.text += delta
          if (meta) r.providerOptions = { ...r.providerOptions, ...meta }
          emit({ kind: "reasoning", step, part: i, text: delta, ...(meta && { providerOptions: r.providerOptions }) })
        }
      }),
    ).pipe(Effect.catchCause((cause) => (halt.aborted ? Effect.void : Effect.failCause(cause))))
    if (halt.aborted)
      return { stopped: true, response: cut(parts), toolCalls: [], finishReason: "stopped", usage: ZERO, text }
    const reply = yield* s.reply
    return {
      stopped: false,
      response: [{ role: "assistant", content: reply.parts }],
      toolCalls: [],
      finishReason: reply.finishReason,
      ...(reply.rawFinishReason !== undefined && { rawFinishReason: reply.rawFinishReason }),
      usage: reply.usage,
      text: reply.text,
    } satisfies Streamed
  })
