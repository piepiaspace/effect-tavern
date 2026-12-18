// Narrate, the Effect face: the scene's prose from a card and a history, as one output or as a stream of its deltas
// and then its output. A tavern streams it over SSE; in process, the capability's trace sink feeds the stream.
import {
  CapabilityError,
  TraceSinkRef,
  type CapabilityTraceEvent,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as Narrate from "@effect-tavern/runtime/src/capabilities/narrate.ts"
import { Effect, Option, Queue, Result, Stream } from "effect"
import { doorStream, isTavern } from "../remote.ts"
import { asking, decoded, inputOf, onModels, type ModelCall } from "../run.ts"

/** What narrate writes from: a card under the player's rows, the scene's state, the history, what the turn reads. */
export type NarrateInput = typeof Narrate.NarrateInput.Encoded
export type NarrateOutput = Narrate.NarrateOutput

/** A narration as it goes: each piece of prose (or reasoning) as it is written, then what it gave. */
export type NarrateFrame =
  | Extract<CapabilityTraceEvent, { kind: "delta" }>
  | { readonly kind: "output"; readonly output: NarrateOutput }

/** A tavern answers narrate as a stream alone: its output is the stream's last frame. */
export const narrate = (input: NarrateInput & ModelCall): Effect.Effect<NarrateOutput, CapabilityError> =>
  isTavern(input.model)
    ? narrateStream(input).pipe(
        Stream.filterMap((f) => (f.kind === "output" ? Result.succeed(f.output) : Result.failVoid)),
        Stream.runHead,
        Effect.flatMap((out) =>
          Option.isSome(out)
            ? Effect.succeed(out.value)
            : Effect.fail(
                new CapabilityError({
                  capability: "narrate",
                  code: "unreachable",
                  message: "the stream ended with no output",
                }),
              ),
        ),
      )
    : asking("narrate", Narrate.NarrateInput, input, Narrate.NarrateCapability.live.execute)

export const narrateStream = (input: NarrateInput & ModelCall): Stream.Stream<NarrateFrame, CapabilityError> => {
  const { model } = input
  if (isTavern(model)) return doorStream<NarrateOutput, NarrateFrame>(model, "narrate", inputOf(input))
  const work = Effect.flatMap(
    decoded("narrate", Narrate.NarrateInput, inputOf(input)),
    Narrate.NarrateCapability.live.execute,
  )
  return Stream.callback<NarrateFrame, CapabilityError>((queue) =>
    Effect.gen(function* () {
      const sink = {
        emit: (e: CapabilityTraceEvent) =>
          e.kind === "delta" ? Queue.offer(queue, e).pipe(Effect.asVoid) : Effect.void,
      }
      const output = yield* onModels({ ...input, model }, Effect.provideService(work, TraceSinkRef, sink))
      yield* Queue.offer(queue, { kind: "output", output })
      yield* Queue.end(queue)
    }),
  )
}
