// A tavern's life seen from another command on the same data directory: whether one serves it (its address file and
// pid, announce.ts), `tavern status` (instant and offline: the library is never opened), `tavern stop`, and what a
// second `tavern start` says while one already serves.
import { Cause, Clock, Duration, Effect } from "effect"
import { alive, announced, holder, libraryFile, type Address } from "../announce.ts"
import { HostSilent, type HostFacts } from "../reach.ts"
import { cells } from "../term/index.ts"
import { over } from "../wire.ts"
import type { Config, World } from "./config.ts"
import type { Device } from "./device.ts"
import { Failed } from "./failed.ts"
import { labelled, screenOf, step, tilde, write } from "./say.ts"
import { words } from "./words.ts"

export interface ServingDeps {
  announced?: (dir: string) => Promise<Address | undefined>
  holder?: (dir: string) => Promise<number | undefined>
}

/** The tavern serving the library in `dir`: its announcement, waiting up to `patience` ms on the Effect `Clock` while
 *  a live owner of the lock has not said one yet (it is still starting). */
export const servingEffect = (
  dir: string,
  patience = 2000,
  deps?: ServingDeps,
): Effect.Effect<Address | undefined, unknown> => {
  const getAnnounced = deps?.announced ?? announced
  const getHolder = deps?.holder ?? holder
  return Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const until = start + patience
    let done = false
    let address: Address | undefined
    yield* Effect.whileLoop({
      while: () => !done,
      body: () =>
        Effect.gen(function* () {
          const a = yield* Effect.tryPromise({ try: () => getAnnounced(dir), catch: (e) => e })
          if (a) {
            address = a
            done = true
            return
          }
          const pid = yield* Effect.tryPromise({ try: () => getHolder(dir), catch: (e) => e })
          const now = yield* Clock.currentTimeMillis
          if (pid === undefined || now >= until) {
            done = true
            return
          }
          yield* Effect.sleep(Duration.millis(Math.min(100, until - now)))
        }),
      step: () => {},
    })
    return address
  })
}

/** The tavern serving the library in `dir`: its announcement, waiting up to `patience` ms while a live owner of the
 *  lock has not said one yet (it is still starting). */
export const serving = (dir: string, patience = 2000, deps?: ServingDeps): Promise<Address | undefined> =>
  Effect.runPromiseExit(servingEffect(dir, patience, deps)).then((exit) => {
    if (exit._tag === "Success") return exit.value
    throw Cause.squash(exit.cause)
  })

/** Wait until `pid` exits, polling every 100 ms on the Effect `Clock`; fails with `stop-timeout` at `patience` ms. */
export const waitForExitEffect = (
  pid: number,
  patience = 15_000,
  isAlive: (pid: number) => boolean = alive,
): Effect.Effect<void, Failed> =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const until = start + patience
    yield* Effect.whileLoop({
      while: () => isAlive(pid),
      body: () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (now >= until)
            return yield* Effect.fail(new Failed({ code: "stop-timeout", message: `process ${pid} still runs`, pid }))
          yield* Effect.sleep(Duration.millis(Math.min(100, until - now)))
        }),
      step: () => {},
    })
  })

/** A second `tavern start` while one serves this library: not an error. It says so, shows the address, opens the page (on a
 *  terminal, unless --no-open) and the command ends 0. An announced owner must answer with its own pid. */
export const already = async (
  c: Pick<Config, "data" | "lang">,
  world: World,
  o: { device: Device; opening: boolean },
): Promise<true | undefined> => {
  const a = await serving(c.data)
  const facts = a && (await about(a.url))
  if (!a) return undefined
  if (facts?.pid !== a.pid) throw new HostSilent({ pid: a.pid, file: libraryFile(c.data) })
  const w = words[c.lang]
  const screen = screenOf(world)
  const n = cells(screen)
  const opened = o.opening && facts.page && (await o.device.open(a.url))
  write(screen, [
    `✓ ${w.already}`,
    ...labelled([[w.label.address, a.url]], n),
    ...step(!facts.page ? w.alreadyStop : opened ? w.alreadyOpened : w.alreadyOpen, n),
  ])
  return true
}

/** What the tavern at `origin` says of itself (GET /api/host), asked directly whatever proxy the environment names;
 *  undefined when it does not answer. */
export const about = async (origin: string, ms = 2000): Promise<HostFacts | undefined> => {
  try {
    const r = await over(`${origin}/api`)(new Request("http://tavern/host", { signal: AbortSignal.timeout(ms) }))
    if (!r.ok) {
      await r.body?.cancel()
      return undefined
    }
    return (await r.json()) as HostFacts
  } catch {
    return undefined
  }
}

export interface Status {
  running: boolean
  url?: string
  pid?: number
  data: string
  version: string
}

/** Running or not, from the address file and the pid alone: no request, no library opened. */
export const status = async (c: Pick<Config, "data" | "version">): Promise<Status> => {
  const a = await announced(c.data)
  return { running: !!a, ...(a && { url: a.url, pid: a.pid }), data: c.data, version: c.version }
}

/** `tavern status`: the facts on stdout (one JSON value under --json); 0 when running, 3 when not. */
export const showStatus = async (c: Config, world: World): Promise<0 | 3> => {
  const s = await status(c)
  if (c.json) world.out.write(`${JSON.stringify(s)}\n`)
  else {
    const w = words[c.lang]
    const screen = screenOf(world, world.out)
    const n = cells(screen)
    const facts: [string, string][] = [
      ...(s.url ? ([[w.label.address, s.url]] as [string, string][]) : []),
      ...(s.pid ? ([[w.label.pid, String(s.pid)]] as [string, string][]) : []),
      [w.label.data, tilde(s.data, world)],
      [w.label.version, s.version],
    ]
    write(screen, [
      s.running ? `✓ ${w.running}` : `✗ ${w.notRunning}`,
      ...labelled(facts, n),
      ...(s.running ? [] : step(w.startIt, n)),
    ])
  }
  return s.running ? 0 : 3
}

/** `tavern stop`: the tavern serving this library is asked to end (SIGTERM, as Ctrl+C would) and waited for; none
 *  running is not a failure. One still alive after `patience` ms is `stop-timeout`. */
export const stop = async (c: Config, world: World, { patience = 15_000 }: { patience?: number } = {}) => {
  const w = words[c.lang]
  const screen = screenOf(world, world.out)
  const n = cells(screen)
  const a = await announced(c.data)
  if (!a) {
    const pid = await holder(c.data)
    if (c.json) world.out.write(`${JSON.stringify({ stopped: false, running: false, ...(pid && { holder: pid }) })}\n`)
    else if (pid) write(screen, [`! ${w.notOurs(pid)}`, ...step(w.notOursNext, n)])
    else write(screen, [w.nothingToStop])
    return
  }
  // the dev session is the person's own `vp dev`, started and stopped in its terminal
  if (a.dev) throw new Failed({ code: "stop-dev", message: `process ${a.pid} is the dev session`, pid: a.pid })
  // The files may have survived a reboot and their pid may now belong to another program.
  if ((await about(a.url))?.pid !== a.pid) throw new HostSilent({ pid: a.pid, file: libraryFile(c.data) })
  try {
    process.kill(a.pid, "SIGTERM")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e
  }
  const waited = await Effect.runPromiseExit(waitForExitEffect(a.pid, patience))
  if (waited._tag === "Failure") throw Cause.squash(waited.cause)
  if (c.json) world.out.write(`${JSON.stringify({ stopped: true, pid: a.pid, url: a.url })}\n`)
  else write(screen, [`✓ ${w.stopped(a.pid)}`])
}
