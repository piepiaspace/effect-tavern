import { Effect, Fiber } from "effect"

/** The clocks a caller puts on a request of its own accord. None is there by default: a model may think in silence for as
 *  long as it likes, and what ends it is its answer, a broken connection or the player's Stop. */
export interface StreamTimeout {
  /** The whole request, however it is answered; the clocks below still watch a stream within it. */
  readonly totalMs?: number
  readonly firstChunkMs?: number
  readonly chunkIdleMs?: number
}

const ACTIVITY_CHUNKS = new Set([
  "text-delta",
  "reasoning-start",
  "reasoning-delta",
  "reasoning-end",
  "tool-input-start",
  "tool-input-delta",
  "tool-input-end",
  "tool-call",
])

export const isActivityChunk = (type: string): boolean => ACTIVITY_CHUNKS.has(type)

/** Effect-Clock backed single-slot watchdog so both production runs and `@effect/vitest` `TestClock` advance it. */
export const makeClockWatchdog = () =>
  Effect.map(Effect.context<never>(), (ctx) => {
    const fork = Effect.runForkWith(ctx)
    let timer: Fiber.Fiber<void, never> | undefined
    const clear = () => {
      if (!timer) return
      const active = timer
      timer = undefined
      fork(Fiber.interrupt(active))
    }
    const arm = (ms: number | undefined, onTimeout: () => void) => {
      clear()
      if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return
      timer = fork(
        Effect.sleep(ms).pipe(
          Effect.andThen(
            Effect.sync(() => {
              timer = undefined
              onTimeout()
            }),
          ),
        ),
      )
    }
    return { arm, clear }
  })

/** Run a promise-returning request under an Effect-Clock timeout (none when `limitMs` is not given), cleanly forwarding
 *  aborts and clearing timers. */
export const withRequestTimeout = async <A>(
  watchdog: { readonly arm: (ms: number | undefined, onTimeout: () => void) => void; readonly clear: () => void },
  outerSignal: AbortSignal,
  limitMs: number | undefined,
  run: (signal: AbortSignal, timedOut: () => Error | undefined) => Promise<A>,
): Promise<A> => {
  const ac = new AbortController()
  const relay = () => ac.abort()
  outerSignal.addEventListener("abort", relay, { once: true })
  let timeoutFailure: Error | undefined
  watchdog.arm(limitMs, () => {
    timeoutFailure = new Error(`model request timeout after ${limitMs}ms`)
    ac.abort()
  })
  try {
    return await run(ac.signal, () => timeoutFailure)
  } finally {
    watchdog.clear()
    outerSignal.removeEventListener("abort", relay)
  }
}
