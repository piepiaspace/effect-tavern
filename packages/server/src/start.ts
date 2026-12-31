// `tavern start`: listener, shutdown and optional static-file handling over the host. What the
// running server says (the banner, its turns, a failure to start) is its logbook's (logbook.ts). While it serves it
// holds the device's wake lock (Android stops a backgrounded Termux otherwise), and on a terminal it opens the page in
// the browser once its own address answers (cli/device.ts; a missing tool does nothing).
import { Cause, Duration, Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { announce, local } from "./announce.ts"
import type { Config } from "./cli/config.ts"
import { noDevice, type Device } from "./cli/device.ts"
import { openHost } from "./host.ts"
import { openLogbook } from "./logbook.ts"
import { refresh } from "./names.ts"
import { app, listen } from "./listener.ts"
import { stderrScreen, type Screen } from "./term/index.ts"
import { over } from "./wire.ts"

export const staticRoot = (dist?: string) => (dist && existsSync(join(dist, "index.html")) ? dist : undefined)

/** A failure `start` has already put on the terminal in plain words: the caller passes it on without saying it again. */
export const told = new WeakSet<object>()

/** Whether the tavern at `origin` answers (`GET /api/host`), asked directly whatever proxy the environment names. */
const answers = async (origin: string, ms = 2000): Promise<boolean> => {
  try {
    const r = await over(`${origin}/api`)(new Request("http://tavern/host", { signal: AbortSignal.timeout(ms) }))
    await r.body?.cancel()
    return r.ok
  } catch {
    return false
  }
}

export interface OpenWhenAnsweringOptions {
  probe?: (origin: string, ms: number) => Promise<boolean>
  intervalMs?: number
  maxAttempts?: number
}

/** Opens the page once the tavern at `origin` answers, giving up after `maxAttempts` tries spaced by `intervalMs`
 *  on the Effect `Clock` (default: 60 tries × 500 ms ≈ 30 s). */
export const openWhenAnsweringEffect = (
  origin: string,
  device: Device,
  { probe = answers, intervalMs = 500, maxAttempts = 60 }: OpenWhenAnsweringOptions = {},
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    let attempt = 0
    let done = false
    let opened = false
    yield* Effect.whileLoop({
      while: () => !done && attempt < maxAttempts,
      body: () =>
        Effect.gen(function* () {
          const ok = yield* Effect.promise(() => probe(origin, intervalMs))
          if (ok) {
            opened = yield* Effect.promise(() => device.open(origin))
            done = true
            return
          }
          attempt++
          if (attempt < maxAttempts) yield* Effect.sleep(Duration.millis(intervalMs))
        }),
      step: () => {},
    })
    return opened
  })

const awaitStopSignal = (signal?: AbortSignal): Effect.Effect<void> =>
  signal?.aborted
    ? Effect.void
    : Effect.callback<void>((resume) => {
        const cleanup = () => {
          process.off("SIGINT", stop)
          process.off("SIGTERM", stop)
          signal?.removeEventListener("abort", stop)
        }
        const stop = () => {
          cleanup()
          resume(Effect.void)
        }
        process.once("SIGINT", stop)
        process.once("SIGTERM", stop)
        signal?.addEventListener("abort", stop, { once: true })
        return Effect.sync(cleanup)
      })

const stopListener = (listener: ReturnType<typeof listen>): Effect.Effect<void> =>
  Effect.promise(async () => {
    const timer = setTimeout(() => void listener.stop(true), 1000)
    try {
      await listener.stop()
    } finally {
      clearTimeout(timer)
    }
  })

export interface StartOptions {
  dist?: string
  screen?: Screen
  device?: Device
  /** Open the page once it answers (a person at a terminal, a page to open, and no `--no-open`). */
  opening?: boolean
  /** Ends the serve; otherwise SIGINT or SIGTERM. */
  signal?: AbortSignal
}

export const startEffect = (
  c: Pick<Config, "data" | "fake" | "port" | "bind" | "lang" | "log" | "version" | "hosts" | "mcpToken"> & {
    json?: boolean
  },
  { dist, screen = stderrScreen(), device = noDevice, opening = false, signal }: StartOptions = {},
): Effect.Effect<void, unknown> => {
  const logbook = openLogbook({ dir: join(c.data, "log"), level: c.log, lang: c.lang, screen })
  return Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => logbook.flush()))
      const root = staticRoot(dist)
      const { handler, data, lib } = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => openHost({ ...c, page: !!root }, logbook), catch: (e) => e }),
        ({ data, lib }) =>
          Effect.ensuring(
            lib.close,
            Effect.sync(() => data.close()),
          ),
      )
      // Scripted hosts stay offline; normal production startup refreshes the vendored name table.
      if (!c.fake) void refresh(data)
      const server = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            listen(
              app(handler, { dist: root, media: lib.cards.pool, bind: c.bind, hosts: c.hosts, lang: c.lang }),
              c.bind,
              c.port,
            ),
          catch: (e) => e,
        }),
        stopListener,
      )
      const origin = local({ address: c.bind, port: server.port! })
      const url = `${origin}${root ? "" : "/api"}`
      const model = c.fake ? "MODEL=fake" : lib.narrateModel()
      logbook.host({ url, data: c.data, version: c.version, ...(model && { model }) })
      // beside the library's lock, where a command looks for its owner (reach.ts)
      yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => announce(c.data, origin), catch: (e) => e }),
        (withdraw) => Effect.sync(() => withdraw()),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() => device.keepAwake()),
        (awake) => Effect.sync(() => awake()),
      )
      if (opening && root && origin) yield* Effect.forkScoped(openWhenAnsweringEffect(origin, device))
      yield* awaitStopSignal(signal)
    }),
  ).pipe(
    Effect.tapError((e) =>
      Effect.sync(() => {
        if (c.json) return
        logbook.host({ failed: e })
        if (typeof e === "object" && e !== null) told.add(e)
      }),
    ),
  )
}

export const start = (
  c: Pick<Config, "data" | "fake" | "port" | "bind" | "lang" | "log" | "version" | "hosts" | "mcpToken"> & {
    json?: boolean
  },
  options: StartOptions = {},
): Promise<void> =>
  Effect.runPromiseExit(startEffect(c, options)).then((exit) => {
    if (exit._tag === "Success") return
    throw Cause.squash(exit.cause)
  })
