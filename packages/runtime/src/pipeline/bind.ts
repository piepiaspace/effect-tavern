// What a story binds a capability to: its own calls, emit and signal for every model call (capabilities/router.ts).
import { Effect } from "effect"
import { routerOf, type RouteHost } from "../capabilities/router.ts"
import { ModelRouter, NEVER_STOPPED_SIGNAL, TraceSinkRef, TurnSignalRef } from "../capabilities/env.ts"
import type { callsFor } from "./calls.ts"
import type { CallEmit } from "./events.ts"
import type { TurnSignal } from "./signal.ts"

/** `effect` run as this story's work: its calls report on `emit` and stop with `signal`. Work that never waits on a
 *  Stop itself (no `signal`) still sends no request once the run is stopped, as `emit` reads it. */
export const bound =
  (calls: ReturnType<typeof callsFor>, emit: CallEmit, signal?: TurnSignal, host?: RouteHost) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, ModelRouter>> =>
    effect.pipe(
      Effect.provideService(ModelRouter, routerOf(calls, host)),
      Effect.provideService(TraceSinkRef, { emit, observe: emit.observe }),
      Effect.provideService(
        TurnSignalRef,
        signal ?? { ...NEVER_STOPPED_SIGNAL, stopped: emit.stopped, isStopped: Effect.sync(emit.stopped) },
      ),
    )
