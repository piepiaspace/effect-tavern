import { Deferred, Effect, Option } from "effect"
// The one way into a run in flight, whatever the run is (an RP turn, a free chat's tool loop, an MCP request driving
// either): the player's Stop, a cut the player aims at one piece of the run by its address, and a question the run puts
// to whoever answers it (a tool call's approval). The run only listens and asks; its holder (run-gate.ts) sends and
// answers. A Stop ends the run wherever it is, and once it is stopped no cut lands and no question waits: every
// question still open is answered none. Fail closed: a question is answered by someone, or it is not answered.

export interface StopSignal {
  /** Whether the player has stopped the run. */
  readonly isStopped: Effect.Effect<boolean>
  /** The same, read at once where no effect runs: the model boundary, which asks no model once the run is stopped. */
  readonly stopped: () => boolean
  /** Completes once the player stops the run. */
  readonly onStop: Effect.Effect<void>
}

export interface RunSignal<Q = never, A = never> extends StopSignal {
  /** Completes when the player cuts `address` (an RP turn's one stage of one node). Listen only while that piece runs:
   *  leaving removes its address from the run, so a cut sent then is refused. */
  readonly listen: (address: string) => Effect.Effect<void>
  /** How long the run has waited on answers so far. */
  readonly waitMs?: () => number
  /** Whether this run was started by an interactive (answering) subscriber, so a disconnect during suspension keeps
   *  the persisted checkpoint intact rather than failing closed like an unattended headless call. */
  readonly interactive?: () => boolean
  /** The answer to `question`, or none when nobody answers it: the run is stopped or over, or no one who answers was
   *  there to hear it when it was asked. The asker turns none into its own refusal (a tool call denied). */
  readonly ask: (question: Q) => Effect.Effect<Option.Option<A>>
}

/** A run's signal and the holder's side of it. `ask` is the holder's (who answers, and how): absent, every question
 *  is answered none at once (an in-process run nobody attends). */
export const makeRunSignal = <Q = never, A = never>(
  ask: (question: Q) => Effect.Effect<Option.Option<A>> = () => Effect.succeedNone,
): {
  readonly signal: RunSignal<Q, A>
  /** False when the run was already stopped. */
  readonly stop: () => boolean
  /** False when nothing listens at `address` now, or the run is stopped. */
  readonly send: (address: string) => boolean
} => {
  const stopped = Deferred.makeUnsafe<void>()
  const cuts = new Map<string, Deferred.Deferred<void>>()
  const fire = (d: Deferred.Deferred<void> | undefined) => {
    if (!d || Deferred.isDoneUnsafe(stopped)) return false
    Deferred.doneUnsafe(d, Effect.void)
    return true
  }
  return {
    signal: {
      isStopped: Effect.sync(() => Deferred.isDoneUnsafe(stopped)),
      stopped: () => Deferred.isDoneUnsafe(stopped),
      onStop: Deferred.await(stopped),
      listen: (address) =>
        Effect.suspend(() => {
          const d = Deferred.makeUnsafe<void>()
          cuts.set(address, d)
          return Deferred.await(d).pipe(Effect.ensuring(Effect.sync(() => void cuts.delete(address))))
        }),
      ask: (question) => Effect.suspend(() => (Deferred.isDoneUnsafe(stopped) ? Effect.succeedNone : ask(question))),
    },
    stop: () => fire(stopped),
    send: (address) => fire(cuts.get(address)),
  }
}
