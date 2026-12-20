import { Effect, Option } from "effect"
import type { NodeId } from "../ids.ts"
import { makeRunSignal, type RunSignal, type StopSignal } from "../run-signal.ts"
import type { PostStageId } from "../stage-state.ts"
// The one way into a running RP action (run-signal.ts, as a turn hears it): the player's Stop, and a skip aimed at one
// stage of one node. The pipeline only listens; whoever runs the action (story-turn.ts, a test) sends. Stop ends the
// whole run wherever it is: before the run's node is written nothing of it is (the write reads the Stop in the same
// step); after, narrate halts its stream and lands what it wrote, a lookup is cut and the node's prose is written
// `stopped`, every later stage is interrupted and writes nothing, and nothing after it starts. A skip interrupts that
// one stage and the pipeline writes `skipped` for it and goes on.

export type SignalAction =
  | { readonly kind: "stop" }
  | { readonly kind: "skip"; readonly node: NodeId; readonly stage: PostStageId }

export interface TurnSignal extends StopSignal {
  /** Subscribe only while this stage is active. Leaving it removes its address from the running action. */
  readonly onSkip: (node: NodeId, stage: PostStageId) => Effect.Effect<void>
}

/** Where a skip of `stage` on `node` is addressed on the run's signal. */
export const skipAddress = (node: NodeId, stage: PostStageId): string => `${node}:${stage}`

/** A run's signal as the RP pipeline hears it: its Stop, and each stage's skip at that stage's address. */
export const turnSignal = (s: Pick<RunSignal, keyof StopSignal | "listen">): TurnSignal => ({
  isStopped: s.isStopped,
  stopped: s.stopped,
  onStop: s.onStop,
  onSkip: (node, stage) => s.listen(skipAddress(node, stage)),
})

/** A signal and its sender, one per run. An unmatched skip can be refused immediately by the host. */
export const makeSignal = (): { readonly signal: TurnSignal; readonly send: (a: SignalAction) => boolean } => {
  const run = makeRunSignal()
  return {
    signal: turnSignal(run.signal),
    send: (a) => (a.kind === "stop" ? run.stop() : run.send(skipAddress(a.node, a.stage))),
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
const skippable = <A, E, R>(
  signal: TurnSignal,
  node: NodeId,
  stage: PostStageId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Guarded<A, E>, never, R> =>
  Effect.raceFirst(signal.onSkip(node, stage).pipe(Effect.as({ kind: "skip" } as const)), settled(effect)).pipe(
    Effect.map((g) => (g.kind === "failed" && signal.stopped() ? ({ kind: "stop" } as const) : g)),
  )

/** Work whose answer is moot once the run is stopped (lookup, a storybook cue): none, the Stop winning a tie. */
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
