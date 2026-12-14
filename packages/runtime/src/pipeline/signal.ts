import { Deferred, Effect, Option } from "effect"
import type { NodeId } from "../ids.ts"
import type { PostStageId } from "../stage-state.ts"
// The one way into a running action: the player's Stop, and a skip aimed at one
// stage of one node. The pipeline only listens; whoever runs the action (server turn.ts, a test) sends. Stop ends the
// whole run wherever it is: narrate halts its stream and lands what it wrote, every other stage is interrupted and
// writes nothing, and nothing after it starts. A skip interrupts that one stage and the
// pipeline writes `skipped` for it and goes on.

export type SignalAction =
  | { readonly kind: "stop" }
  | { readonly kind: "skip"; readonly node: NodeId; readonly stage: PostStageId }

export interface TurnSignal {
  /** Whether the player has stopped the run. */
  readonly isStopped: Effect.Effect<boolean>
  /** The same, read at once where no effect runs: the model boundary, which asks no model once the run is stopped. */
  readonly stopped: () => boolean
  /** Completes once the player stops the run: what narrate's stream halts on. */
  readonly onStop: Effect.Effect<void>
  /** Subscribe only while this stage is active. Leaving it removes its address from the running action. */
  readonly onSkip: (node: NodeId, stage: PostStageId) => Effect.Effect<void>
  /** Synchronously marks that non-empty prose has started streaming, ahead of event queue drain. */
  readonly markProse: () => void
  /** Whether non-empty prose has started streaming in this run. */
  readonly hasProse: () => boolean
}

/** A signal and its sender, one per run. An unmatched skip can be refused immediately by the host. */
export const makeSignal = (): { readonly signal: TurnSignal; readonly send: (a: SignalAction) => boolean } => {
  const stopped = Deferred.makeUnsafe<void>()
  const skips = new Map<string, Deferred.Deferred<void>>()
  const onStop = Deferred.await(stopped)
  let prose = false
  return {
    signal: {
      isStopped: Effect.sync(() => Deferred.isDoneUnsafe(stopped)),
      stopped: () => Deferred.isDoneUnsafe(stopped),
      onStop,
      onSkip: (node, stage) =>
        Effect.suspend(() => {
          const key = `${node}:${stage}`
          const d = Deferred.makeUnsafe<void>()
          skips.set(key, d)
          return Deferred.await(d).pipe(Effect.ensuring(Effect.sync(() => void skips.delete(key))))
        }),
      markProse: () => {
        prose = true
      },
      hasProse: () => prose,
    },
    send: (a) => {
      const d = a.kind === "stop" ? stopped : skips.get(`${a.node}:${a.stage}`)
      if (!d || Deferred.isDoneUnsafe(stopped)) return false
      Deferred.doneUnsafe(d, Effect.void)
      return true
    },
  }
}

/** A signal nobody sends: an in-process run that nothing stops. */
export const unsignalled = (): TurnSignal => makeSignal().signal

/** How a guarded stage ended: its value or its failure, or the signal that cut it. */
export type Guarded<A, E> =
  | { readonly kind: "done"; readonly value: A }
  | { readonly kind: "failed"; readonly error: E }
  | { readonly kind: "stop" }
  | { readonly kind: "skip" }

const settled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.result(effect).pipe(
    Effect.map((r): Guarded<A, E> =>
      r._tag === "Success" ? { kind: "done", value: r.success } : { kind: "failed", error: r.failure },
    ),
  )

/** One post stage of `node` under the signal: not started once the run is stopped, cut by a Stop or its own skip. */
export const guard = <A, E, R>(
  signal: TurnSignal,
  node: NodeId,
  stage: PostStageId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Guarded<A, E>, never, R> =>
  Effect.gen(function* () {
    if (yield* signal.isStopped) return { kind: "stop" } as const
    return yield* Effect.raceFirst(
      signal.onStop.pipe(Effect.as({ kind: "stop" } as const)),
      skippable(signal, node, stage, effect),
    )
  })

/** A stage cut only by its skip (a stop is the stage's own to handle: narrate lands what it wrote). */
export const skippable = <A, E, R>(
  signal: TurnSignal,
  node: NodeId,
  stage: PostStageId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Guarded<A, E>, never, R> =>
  Effect.raceFirst(signal.onSkip(node, stage).pipe(Effect.as({ kind: "skip" } as const)), settled(effect)).pipe(
    Effect.map((g) => (g.kind === "failed" && signal.stopped() ? ({ kind: "stop" } as const) : g)),
  )

/** Work before any node lands (lookup or direct): none once the run is stopped. */
export const untilStop = <A, E, R>(
  signal: TurnSignal,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.gen(function* () {
    if (yield* signal.isStopped) return Option.none()
    return yield* Effect.raceFirst(
      // A stage may return its failure as a value. Stop still wins when both settle in the same turn.
      effect.pipe(Effect.map((value) => (signal.stopped() ? Option.none<A>() : Option.some(value)))),
      signal.onStop.pipe(Effect.as(Option.none())),
    ).pipe(Effect.catch((e) => (signal.stopped() ? Effect.succeed(Option.none<A>()) : Effect.fail(e))))
  })
