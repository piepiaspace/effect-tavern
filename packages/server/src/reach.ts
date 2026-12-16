// How a command reaches its library, by itself. `--server` names a tavern (on another machine, say) and nothing local
// is read. Otherwise the data directory says: a live owner that announced its address (announce.ts) is talked to over
// the network, the way the page talks to it; nobody holding the library, the command opens it and calls the same
// handler in-process. An owner still starting is waited for about two seconds; one that never says where it listens
// (an older binary) is exit 3 naming its pid. Under MODEL=fake a command never reaches a tavern that is not scripted:
// that would spend tokens the person did not mean to.
//
// In-process, the caller is the person at the terminal: a local directory may be added as a card library. Over the
// network a command has what the wire gives anyone.
import type { HostFacts } from "@effect-tavern/runtime/src/api.ts"
import { Cause, Clock, Duration, Effect } from "effect"
import { announced, holder, libraryFile, type Address } from "./announce.ts"
import { host, type CliHost } from "./cli-host.ts"
import type { Config } from "./cli/config.ts"
import { Answered, HostNotScripted, HostSilent, Refused } from "./errors.ts"
import { openHost } from "./host.ts"
import { handle } from "./serve.ts"
import { over, Unreachable } from "./wire.ts"

export type { HostFacts }
export { HostNotScripted, HostSilent }

export interface Reached {
  host: CliHost
  /** The tavern's address when the command talks to one; absent when it opened the library itself. */
  at?: string
  /** It was found by its announcement, not named by --server. */
  found?: boolean
}

export interface ReachDeps {
  announced?: (dir: string) => Promise<Address | undefined>
  holder?: (dir: string) => Promise<number | undefined>
  remote?: (url: string, c: Pick<Config, "fake" | "data">, owner?: number) => Promise<CliHost>
  inProcess?: (c: Pick<Config, "data" | "fake">) => Promise<CliHost>
}

/** `--server http://host:port`, with or without the old `/api` suffix: the tavern's origin. */
const origin = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api$/, "")

/** The tavern at `url`, after it has said who it is (and so that it answers at all). */
const defaultRemote = async (url: string, c: Pick<Config, "fake" | "data">, owner?: number): Promise<CliHost> => {
  const api = over(`${url}/api`)
  const r = await api(new Request("http://tavern/host"))
  // an older tavern has no /host: not scripted, as far as anyone can tell
  const about = r.ok ? ((await r.json()) as HostFacts) : await r.body?.cancel()
  if (owner !== undefined && about?.pid !== owner) throw new HostSilent({ pid: owner, file: libraryFile(c.data) })
  if (c.fake && !about?.scripted) throw new HostNotScripted({ url })
  return host(api)
}

/** The library opened here, its own requests answered by the same handler a listener mounts. */
const defaultInProcess = async (c: Pick<Config, "data" | "fake">): Promise<CliHost> => {
  const { lib, data } = await openHost({ data: c.data, fake: c.fake })
  return {
    ...host(handle(lib, { dirs: true, scripted: c.fake })),
    installSource: async (source) => {
      try {
        return await lib.cards.installFrom(source, { via: "file" }, { replace: true })
      } catch (e) {
        if (e instanceof Refused) throw new Answered({ status: e.status ?? 400, message: e.message, code: e.code })
        throw e
      }
    },
    drain: (timeoutMs = 30_000) =>
      Effect.runPromise(lib.drain.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.asVoid)),
    close: () =>
      Effect.runPromise(
        Effect.ensuring(
          lib.close,
          Effect.sync(() => data.close()),
        ),
      ),
  }
}

export const reachEffect = (
  c: Pick<Config, "server" | "data" | "fake">,
  { patience = 2000, deps }: { patience?: number; deps?: ReachDeps } = {},
): Effect.Effect<Reached, unknown> => {
  const getAnnounced = deps?.announced ?? announced
  const getHolder = deps?.holder ?? holder
  const connectRemote = deps?.remote ?? defaultRemote
  const openLocal = deps?.inProcess ?? defaultInProcess
  return Effect.gen(function* () {
    if (c.server) {
      const at = origin(c.server)
      const h = yield* Effect.tryPromise({ try: () => connectRemote(at, c), catch: (e) => e })
      return { host: h, at }
    }
    const start = yield* Clock.currentTimeMillis
    const until = start + patience
    let result: Reached | undefined
    yield* Effect.whileLoop({
      while: () => result === undefined,
      body: () =>
        Effect.gen(function* () {
          const said = yield* Effect.tryPromise({ try: () => getAnnounced(c.data), catch: (e) => e })
          if (said) {
            const connected = yield* Effect.tryPromise({
              try: () => connectRemote(said.url, c, said.pid),
              catch: (e) => e,
            }).pipe(Effect.result)
            if (connected._tag === "Success") {
              result = { host: connected.success, at: said.url, found: true }
              return
            }
            const now = yield* Clock.currentTimeMillis
            // the owner said where it listens and does not answer there: it may be going away; past the wait, it is so
            if (!(connected.failure instanceof Unreachable) || now >= until)
              return yield* Effect.fail(connected.failure)
          } else {
            const pid = yield* Effect.tryPromise({ try: () => getHolder(c.data), catch: (e) => e })
            if (pid === undefined) {
              const opened = yield* Effect.tryPromise({ try: () => openLocal(c), catch: (e) => e }).pipe(Effect.result)
              if (opened._tag === "Success") {
                result = { host: opened.success }
                return
              }
              const now = yield* Clock.currentTimeMillis
              // someone took the library between the look and the open: they are its owner now
              if ((opened.failure as { code?: unknown } | null)?.code !== "library-held" || now >= until)
                return yield* Effect.fail(opened.failure)
            } else {
              const now = yield* Clock.currentTimeMillis
              if (now >= until) return yield* Effect.fail(new HostSilent({ pid, file: libraryFile(c.data) }))
            }
          }
          const now = yield* Clock.currentTimeMillis
          const remaining = until - now
          if (remaining > 0) yield* Effect.sleep(Duration.millis(Math.min(100, remaining)))
        }),
      step: () => {},
    })
    return result!
  })
}

export const reach = (
  c: Pick<Config, "server" | "data" | "fake">,
  options: { patience?: number; deps?: ReachDeps } = {},
): Promise<Reached> =>
  Effect.runPromiseExit(reachEffect(c, options)).then((exit) => {
    if (exit._tag === "Success") return exit.value
    throw Cause.squash(exit.cause)
  })
