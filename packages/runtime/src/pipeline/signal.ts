import { Deferred, Effect, Option } from "effect"
import type { NodeId } from "../ids.ts"
import type { PostStageId } from "../stage-state.ts"
// The one way into a running action (docs/turn-pipeline-sdd-brief.md §2.4): the player's Stop, and a skip aimed at one
// stage of one node. The pipeline only listens; whoever runs the action (server turn.ts, a test) sends. Stop ends the
// whole run wherever it is: narrate halts its stream and lands what it wrote, every other stage is interrupted and
// writes nothing, and nothing after it starts. A skip interrupts that one stage (or meets it when it starts) and the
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
  /** Completes when the run is stopped or `stage` on `node` is skipped, saying which. */
  readonly awaitStage: (node: NodeId, stage: PostStageId) => Effect.Effect<"stop" | "skip">
  /** Completes when `stage` on `node` is skipped (a passage's narration, which a stop halts instead of cutting). */
  readonly onSkip: (node: NodeId, stage: PostStageId) => Effect.Effect<void>
}

/** A signal and its sender, one per run. A skip sent before its stage starts meets the stage when it does. */
export const makeSignal = (): { readonly signal: TurnSignal; readonly send: (a: SignalAction) => void } => {
  const stopped = Deferred.makeUnsafe<void>()
  const skips = new Map<string, Deferred.Deferred<void>>()
  const skipOf = (node: NodeId, stage: PostStageId) => {
    const key = `${node}:${stage}`
    let d = skips.get(key)
    if (!d) skips.set(key, (d = Deferred.makeUnsafe<void>()))
    return d
  }
  const onStop = Deferred.await(stopped)
  return {
    signal: {
      isStopped: Effect.sync(() => Deferred.isDoneUnsafe(stopped)),
      stopped: () => Deferred.isDoneUnsafe(stopped),
      onStop,
      awaitStage: (node, stage) =>
        Effect.raceFirst(
          onStop.pipe(Effect.as("stop" as const)),
          Deferred.await(skipOf(node, stage)).pipe(Effect.as("skip" as const)),
        ),
      onSkip: (node, stage) => Deferred.await(skipOf(node, stage)),
    },
    send: (a) => {
      Deferred.doneUnsafe(a.kind === "stop" ? stopped : skipOf(a.node, a.stage), Effect.void)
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
    const g = yield* Effect.raceFirst(
      settled(effect),
      signal.awaitStage(node, stage).pipe(Effect.map((kind): Guarded<A, E> => ({ kind }))),
    )
    // a failure once the run is stopped is the stop's: the model boundary refused the stage's call
    return g.kind === "failed" && signal.stopped() ? ({ kind: "stop" } as const) : g
  })

/** A stage cut only by its skip (a stop is the stage's own to handle: narrate lands what it wrote). */
export const skippable = <A, E, R>(
  signal: TurnSignal,
  node: NodeId,
  stage: PostStageId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Guarded<A, E>, never, R> =>
  Effect.raceFirst(settled(effect), signal.onSkip(node, stage).pipe(Effect.as({ kind: "skip" } as const)))

/** Work before any node lands (lookup, decide, direct): none once the run is stopped. */
export const untilStop = <A, E, R>(
  signal: TurnSignal,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.gen(function* () {
    if (yield* signal.isStopped) return Option.none()
    return yield* Effect.raceFirst(
      effect.pipe(Effect.map(Option.some)),
      signal.onStop.pipe(Effect.as(Option.none())),
    ).pipe(Effect.catch((e) => (signal.stopped() ? Effect.succeed(Option.none<A>()) : Effect.fail(e))))
  })
