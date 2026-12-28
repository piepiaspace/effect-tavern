import { Effect, Fiber } from "effect"
import type { Effort } from "./call.ts"

/** Default wait for the first visible/tool/reasoning chunk on a streaming call. */
export const DEFAULT_FIRST_CHUNK_MS = 45_000
/** Reasoning models can think before emitting their first chunk. */
export const DEFAULT_REASONING_FIRST_CHUNK_MS = 120_000
/** Default maximum silence between chunks before the stream is treated as stalled. */
export const DEFAULT_CHUNK_IDLE_MS = 90_000
/** Default ceiling for non-streaming single requests (`object` / `text`). */
export const DEFAULT_REQUEST_MS = 120_000
export const DEFAULT_REASONING_REQUEST_MS = 300_000

export interface StreamTimeout {
  /** The whole request, however it is answered; the clocks below still watch a stream within it. */
  readonly totalMs?: number
  readonly firstChunkMs?: number
  readonly chunkIdleMs?: number
}

export const defaultFirstChunkMs = (effort?: Effort): number =>
  effort && effort !== "off" ? DEFAULT_REASONING_FIRST_CHUNK_MS : DEFAULT_FIRST_CHUNK_MS

export const defaultRequestMs = (effort?: Effort): number =>
  effort && effort !== "off" ? DEFAULT_REASONING_REQUEST_MS : DEFAULT_REQUEST_MS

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

/** Run a promise-returning request under an Effect-Clock timeout, cleanly forwarding aborts and clearing timers. */
export const withRequestTimeout = async <A>(
  watchdog: { readonly arm: (ms: number | undefined, onTimeout: () => void) => void; readonly clear: () => void },
  outerSignal: AbortSignal,
  limitMs: number,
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
