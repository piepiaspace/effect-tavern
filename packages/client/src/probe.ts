// The probes of one provider's detail (issue #79): connectivity (the listing from every endpoint) and one test per
// model, each a slot the view reads as a value, filled by the runs the store starts. A result answers the
// configuration it ran on, so the store watches the provider: the address, proxy, headers, key or default protocol
// changed clears every slot and tries the address again; a model's own protocol changed clears that model's. The
// slots are the detail's, which remounts per provider: another provider's results would answer another configuration.
// A decision provider's detail runs its models' tests on the same `createTests`, under its own configuration.
import type { ModelId, ProviderId } from "@effect-tavern/provider/src/ids.ts"
import type { Probe, Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { type Accessor, createEffect, createSignal, flush, untrack } from "solid-js"

/** A slot through its states. `run` counts the starts; a result lands only on the running slot of its own run, so a
 *  later start or a clear voids what is still in flight (one idiom for the connectivity and for every model). */
export type Slot<T> = { run: number } & ({ state: "idle" } | { state: "running" } | { state: "done"; result: T })
export interface Probes {
  reach: Slot<Probe[]>
  tests: Record<string, Slot<Probe>>
}
export const IDLE: Slot<never> = { run: 0, state: "idle" }
const start = <T>(s: Slot<T> | undefined): Slot<T> => ({ run: (s?.run ?? 0) + 1, state: "running" })
const land = <T>(s: Slot<T> | undefined, run: number, result: T): Slot<T> | undefined =>
  s?.state === "running" && s.run === run ? { run, state: "done", result } : s
/** Idle again, its run kept: what is in flight on that run is voided, the next start counts on. */
const clear = <T>(s: Slot<T>): Slot<T> => ({ run: s.run, state: "idle" })
export const result = <T>(s: Slot<T> | undefined): T | undefined => (s?.state === "done" ? s.result : undefined)

/** What a probe that could not be made looks like (the server refused the request: no key, no endpoint): no URL. */
export const refused = (e: unknown): Probe => ({
  formats: [],
  url: "",
  method: "",
  status: 0,
  ms: 0,
  ok: false,
  error: e instanceof Error ? e.message : String(e),
})
/** What the connectivity answers, and every model's test with it. */
const configOf = (p: Provider): string => JSON.stringify([p.endpoints, p.proxy, p.headers, p.secret, p.defaultFormat])
/** What a model's test answers besides: the protocol it goes under. */
const formatsOf = (p: Provider | undefined): Record<string, Format> =>
  Object.fromEntries((p?.models ?? []).map((m) => [m.id, m.format ?? p!.defaultFormat]))
/** The models whose protocol changed between two readings; one added or removed did not. */
const reformatted = (now: Record<string, Format>, prev: Record<string, Format>): string[] =>
  Object.keys(now).filter((id) => prev[id] !== undefined && prev[id] !== now[id])

const WORKERS = 3
interface Tests<T> {
  tests: Accessor<Record<string, Slot<T>>>
  /** 检测全部 in flight. */
  batch: Accessor<boolean>
  /** One model: a request for a few tokens under its format. */
  test: (model: ModelId) => Promise<void>
  /** The given models, WORKERS at a time in that order; `stop` lets those in flight finish and starts no more. */
  testAll: (models: readonly ModelId[]) => Promise<void>
  stop: () => void
  /** Every result forgotten and the batch ended; with `ids`, those models' results alone. */
  clear: (ids?: readonly string[]) => void
}
/** One test per model. `ready` is awaited before any request goes out: what the page has typed and not yet saved (a key,
 *  an address), or the test would answer for the configuration before it. That save clears the results it finds, so a
 *  run starts only once it has. */
export const createTests = <T>(opts: {
  ready: () => Promise<unknown>
  run: (model: ModelId) => Promise<T>
}): Tests<T> => {
  const [tests, setTests] = createSignal<Record<string, Slot<T>>>({})
  const [batch, setBatch] = createSignal(false)
  let batchRun = 0 // the batch whose workers may go on; a stop or a clear voids it the way a slot's run does
  let batching = false // what the handlers see at once (a signal's write lands on the microtask)
  let waiting = false // the batch is still on `ready`: the clear its save brings is not one under it
  const stop = () => {
    batchRun++
    batching = waiting = false
    setBatch(false)
  }
  const settled = async () => {
    await opts.ready()
    flush() // the effects that clear for what was saved run now, not over the run about to start
  }
  const begin = async (model: ModelId) => {
    let run = 0
    setTests((cur) => {
      const s = start(cur[model])
      run = s.run
      return { ...cur, [model]: s }
    })
    const got = await opts.run(model)
    setTests((cur) => {
      const s = land(cur[model], run, got)
      return s ? { ...cur, [model]: s } : cur
    })
  }
  return {
    tests,
    batch,
    test: async (model) => {
      await settled()
      await begin(model)
    },
    testAll: async (models) => {
      if (batching) return
      const mine = ++batchRun
      batching = waiting = true
      setBatch(true)
      await settled()
      if (batchRun !== mine) return
      waiting = false
      const queue = [...models]
      const worker = async () => {
        for (let m = queue.shift(); m !== undefined && batchRun === mine; m = queue.shift()) await begin(m)
      }
      await Promise.all(Array.from({ length: WORKERS }, worker))
      if (batchRun === mine) stop()
    },
    stop,
    clear: (ids) => {
      if (!ids && !waiting) stop()
      setTests((cur) =>
        Object.fromEntries(Object.entries(cur).map(([id, s]) => [id, !ids || ids.includes(id) ? clear(s) : s])),
      )
    },
  }
}

export interface Probing extends Omit<Tests<Probe>, "tests" | "clear"> {
  probes: Accessor<Probes>
  /** Connectivity: the listing from every endpoint the provider has, through its proxy with its key. */
  reach: () => Promise<void>
  /** Every result forgotten and the address tried again: for a key replaced in place, which changes nothing the
   *  store watches. */
  restart: () => void
}
export const createProbing = (opts: {
  provider: Accessor<Provider | undefined>
  defaultProxy: Accessor<string | false | null>
  /** Awaited before any request goes out: the page's writes in flight, or the probe would go out without them. */
  ready: () => Promise<unknown>
  /** The wire: the connectivity's probes without a model, that model's one probe with it. */
  run: (id: ProviderId, model?: ModelId) => Promise<Probe[]>
}): Probing => {
  const [reached, setReached] = createSignal<Slot<Probe[]>>(IDLE)
  // the provider as it is when a run starts, a snapshot (the effects below answer its changes)
  const current = () => untrack(opts.provider)?.id
  const {
    tests,
    clear: clearTests,
    ...models
  } = createTests<Probe>({
    ready: opts.ready,
    run: async (model) => {
      try {
        const id = current()
        const got = id === undefined ? undefined : await opts.run(id, model)
        return got?.[0] ?? refused(new Error("no probe"))
      } catch (e) {
        return refused(e)
      }
    },
  })
  const clearAll = () => {
    clearTests()
    setReached(clear)
  }
  const reach = async () => {
    const id = current()
    if (id === undefined) return
    await opts.ready()
    let run = 0
    setReached((s) => {
      const next = start(s)
      run = next.run
      return next
    })
    const got = await opts.run(id).catch((e: unknown) => [refused(e)])
    setReached((s) => land(s, run, got) ?? s)
  }
  const restart = () => {
    clearAll()
    void reach()
  }
  createEffect(opts.defaultProxy, (value, prev) => {
    if (prev !== undefined && prev !== value && untrack(opts.provider)?.proxy === undefined) clearAll()
  })
  // the configuration changed under the results (it was just saved: this is the moment to know the address)
  createEffect(
    () => {
      const p = opts.provider()
      return p && configOf(p)
    },
    (fp, prev) => {
      if (prev !== undefined && fp !== undefined && fp !== prev) restart()
    },
  )
  createEffect(
    () => formatsOf(opts.provider()),
    (now, prev) => {
      const changed = prev ? reformatted(now, prev) : []
      if (changed.length) clearTests(changed)
    },
  )
  return { probes: () => ({ reach: reached(), tests: tests() }), ...models, reach, restart }
}
