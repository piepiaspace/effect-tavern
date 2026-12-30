// Work that writes as it goes, asked for whole or followed: each piece as it is written, then what it gave. A tavern
// answers it over SSE alone; in process, the capability's trace sink feeds the stream.
import {
  TraceSinkRef,
  type CapabilityError,
  type CapabilityTraceEvent,
  type ModelRouter,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CatalogOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { Effect, Option, Queue, Result, Stream } from "effect"
import { askedOf, run, type ModelCall } from "./asking.ts"
import { doorStream, isTavern } from "./remote.ts"
import { kept, type Cancel, type Compiled } from "./run.ts"

/** Work as it goes: each piece of text (or reasoning) as it is written, then what it gave. */
export type Frame<O> =
  | Extract<CapabilityTraceEvent, { kind: "delta" }>
  | { readonly kind: "output"; readonly output: O }

export const following =
  <In extends CatalogOp["input"], I, O>(
    d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
    compiled?: Compiled,
  ) =>
  (call: In["Encoded"] & ModelCall): Stream.Stream<Frame<O>, CapabilityError> => {
    const { model } = call
    if (isTavern(model)) {
      const input = askedOf(call)
      const refused = kept(d.name, input, compiled)
      return refused ? Stream.fail(refused) : doorStream<O>(model, d.name, input, call.cadence)
    }
    return Stream.callback<Frame<O>, CapabilityError>((queue) =>
      Effect.gen(function* () {
        const sink = {
          emit: (e: CapabilityTraceEvent) =>
            e.kind === "delta" ? Queue.offer(queue, e).pipe(Effect.asVoid) : Effect.void,
        }
        const output = yield* run(d, { ...call, model }, compiled).pipe(Effect.provideService(TraceSinkRef, sink))
        yield* Queue.offer(queue, { kind: "output", output })
        yield* Queue.end(queue)
      }),
    )
  }

/** What it gave, its pieces passed over: a tavern's answer is its stream's last frame. */
export const whole =
  <In extends CatalogOp["input"], I, O>(
    d: CatalogOp<string, In, CatalogOp["output"], I, O, ModelRouter>,
    compiled?: Compiled,
  ) =>
  (call: In["Encoded"] & ModelCall): Effect.Effect<O, CapabilityError> => {
    const { model } = call
    if (!isTavern(model)) return run(d, { ...call, model }, compiled)
    return following(
      d,
      compiled,
    )(call).pipe(
      Stream.filterMap((f) => (f.kind === "output" ? Result.succeed(f.output) : Result.failVoid)),
      Stream.runHead,
      Effect.map(Option.getOrThrow), // a door's stream gives its output or fails (remote.ts `doorStream`)
    )
  }

/** Settles as an interruption once the caller's signal aborts. */
const aborted = (signal: AbortSignal) =>
  Effect.callback<never>((resume) => {
    const stop = () => resume(Effect.interrupt)
    if (signal.aborted) return stop()
    signal.addEventListener("abort", stop, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", stop))
  })

/** The plain face of work followed as it goes. A `break` or the caller's signal cancels it; after an abort the iteration
 *  throws, as the promise of the same work rejects, so what was cut short is never read as finished. */
export const iterated = <A, E>(stream: Stream.Stream<A, E>, { signal }: Cancel = {}): AsyncIterable<A> =>
  Stream.toAsyncIterable(
    signal
      ? Stream.suspend(() =>
          signal.aborted ? Stream.fromEffect(Effect.interrupt) : Stream.interruptWhen(stream, aborted(signal)),
        )
      : stream,
  )
