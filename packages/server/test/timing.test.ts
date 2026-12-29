// Virtual-time (TestClock) boundary tests for SSE keepalive heartbeats, reach, serving, stop wait, and
// openWhenAnswering: every timer and deadline runs on Effect's Clock, verified to the exact millisecond.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Duration, Effect, Exit, Fiber, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { readTurnEvents, TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import type { PublicEvent } from "../src/library.ts"
import { noDevice } from "../src/cli/device.ts"
import { servingEffect, waitForExitEffect } from "../src/cli/lifecycle.ts"
import { HostSilent, reachEffect } from "../src/reach.ts"
import { KEEPALIVE_MS, sseFrames } from "../src/serve.ts"
import { openWhenAnsweringEffect, start } from "../src/start.ts"
import type { CliHost } from "../src/cli-host.ts"

const decoder = new TextDecoder()

it.effect("SSE keepalive: silent at 14,999ms, first frame at 15,000ms, stops on stream end", () =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<PublicEvent, Cause.Done>()
    const chunks: string[] = []
    const fiber = yield* Stream.runForEach(sseFrames(Stream.fromQueue(queue)), (chunk) =>
      Effect.sync(() => {
        chunks.push(decoder.decode(chunk))
      }),
    ).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(KEEPALIVE_MS - 1))
    assert.deepEqual(chunks, [])

    yield* TestClock.adjust(Duration.millis(1))
    assert.deepEqual(chunks, [": keepalive\n\n"])

    yield* TestClock.adjust(Duration.millis(KEEPALIVE_MS))
    assert.deepEqual(chunks, [": keepalive\n\n", ": keepalive\n\n"])

    yield* Queue.end(queue)
    yield* Fiber.join(fiber)
    const countAfterEnd = chunks.length
    assert.equal(chunks.at(-1), TURN_END_FRAME)

    yield* TestClock.adjust(Duration.millis(KEEPALIVE_MS * 3))
    assert.equal(chunks.length, countAfterEnd)
  }),
)

it.effect("SSE keepalive: an hour of silence is kept alive throughout, and its reader hears only the events", () =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<PublicEvent, Cause.Done>()
    const chunks: Uint8Array[] = []
    const fiber = yield* Stream.runForEach(sseFrames(Stream.fromQueue(queue)), (chunk) =>
      Effect.sync(() => void chunks.push(chunk)),
    ).pipe(Effect.forkChild)
    const beats = () => chunks.filter((c) => decoder.decode(c) === ": keepalive\n\n").length

    yield* TestClock.adjust("60 minutes")
    assert.equal(beats(), 3_600_000 / KEEPALIVE_MS)
    const said = { kind: "stage", phase: "narrate" } as const
    yield* Queue.offer(queue, said)
    yield* TestClock.adjust("20 minutes")
    assert.equal(beats(), 4_800_000 / KEEPALIVE_MS)
    yield* Queue.end(queue)
    yield* Fiber.join(fiber)

    const heard: unknown[] = []
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk)
        c.close()
      },
    })
    const ended = yield* Effect.promise(() => readTurnEvents(body, (e) => heard.push(e)))
    assert.equal(ended, true)
    assert.deepEqual(heard, [said])
  }),
)

it.effect("SSE keepalive: stops immediately when reader disconnects (fiber interrupted)", () =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<PublicEvent, Cause.Done>()
    const chunks: string[] = []
    const fiber = yield* Stream.runForEach(
      sseFrames(Stream.fromQueue(queue), ["attach", { phase: "narrate", draft: null }]),
      (chunk) =>
        Effect.sync(() => {
          chunks.push(decoder.decode(chunk))
        }),
    ).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(KEEPALIVE_MS))
    assert.equal(chunks.filter((c) => c === ": keepalive\n\n").length, 1)

    yield* Fiber.interrupt(fiber)
    const countAfterCancel = chunks.length
    yield* TestClock.adjust(Duration.millis(KEEPALIVE_MS * 4))
    assert.equal(chunks.length, countAfterCancel)
  }),
)

it.effect(
  "reachEffect: waits until patience deadline then fails with HostSilent, or returns immediately when announced",
  () =>
    Effect.gen(function* () {
      // Silent holder hits exact 2000ms deadline
      const silentFiber = yield* reachEffect(
        { data: "/tmp/tavern-virtual", fake: false },
        {
          patience: 2000,
          deps: {
            announced: async () => undefined,
            holder: async () => 4242,
          },
        },
      ).pipe(Effect.exit, Effect.forkChild)

      yield* TestClock.adjust(Duration.millis(1999))
      assert.equal(silentFiber.pollUnsafe(), undefined)

      yield* TestClock.adjust(Duration.millis(1))
      const exit = yield* Fiber.join(silentFiber)
      assert.ok(Exit.isFailure(exit))
      const err = exit.cause.reasons[0]
      assert.ok(err?._tag === "Fail" && err.error instanceof HostSilent && err.error.pid === 4242)

      // Mid-wait announcement succeeds immediately
      let announcedYet = false
      const fakeHost = { close() {} } as CliHost
      const arrivingFiber = yield* reachEffect(
        { data: "/tmp/tavern-virtual", fake: false },
        {
          patience: 2000,
          deps: {
            announced: async () => (announcedYet ? { pid: 4242, url: "http://127.0.0.1:7777" } : undefined),
            holder: async () => 4242,
            remote: async () => fakeHost,
          },
        },
      ).pipe(Effect.forkChild)

      yield* TestClock.adjust(Duration.millis(300))
      assert.equal(arrivingFiber.pollUnsafe(), undefined)

      announcedYet = true
      yield* TestClock.adjust(Duration.millis(100))
      const reached = yield* Fiber.join(arrivingFiber)
      assert.equal(reached.found, true)
      assert.equal(reached.at, "http://127.0.0.1:7777")
    }),
)

it.effect("servingEffect: respects patience deadline and returns immediately when announced or holder exits", () =>
  Effect.gen(function* () {
    const waitingFiber = yield* servingEffect("/tmp/tavern-virtual", 2000, {
      announced: async () => undefined,
      holder: async () => 9999,
    }).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(1999))
    assert.equal(waitingFiber.pollUnsafe(), undefined)

    yield* TestClock.adjust(Duration.millis(1))
    const waited = yield* Fiber.join(waitingFiber)
    assert.equal(waited, undefined)

    // Announces mid-wait
    let ready = false
    const readyFiber = yield* servingEffect("/tmp/tavern-virtual", 2000, {
      announced: async () => (ready ? { pid: 9999, url: "http://127.0.0.1:8888" } : undefined),
      holder: async () => 9999,
    }).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(200))
    ready = true
    yield* TestClock.adjust(Duration.millis(100))
    const readyAddress = yield* Fiber.join(readyFiber)
    assert.deepEqual(readyAddress, { pid: 9999, url: "http://127.0.0.1:8888" })
  }),
)

it.effect(
  "waitForExitEffect: fails with stop-timeout at patience deadline, or succeeds immediately when process exits",
  () =>
    Effect.gen(function* () {
      const stuckFiber = yield* waitForExitEffect(7777, 15_000, () => true).pipe(Effect.exit, Effect.forkChild)

      yield* TestClock.adjust(Duration.millis(14_999))
      assert.equal(stuckFiber.pollUnsafe(), undefined)

      yield* TestClock.adjust(Duration.millis(1))
      const exit = yield* Fiber.join(stuckFiber)
      assert.ok(Exit.isFailure(exit))
      const err = exit.cause.reasons[0]
      assert.ok(err?._tag === "Fail" && err.error.code === "stop-timeout" && err.error.pid === 7777)

      // Exits mid-wait
      let running = true
      const exitingFiber = yield* waitForExitEffect(7777, 15_000, () => running).pipe(Effect.forkChild)
      yield* TestClock.adjust(Duration.millis(250))
      assert.equal(exitingFiber.pollUnsafe(), undefined)

      running = false
      yield* TestClock.adjust(Duration.millis(100))
      yield* Fiber.join(exitingFiber)
    }),
)

it.effect("openWhenAnsweringEffect: retries at interval up to maxAttempts, and stops immediately on success", () =>
  Effect.gen(function* () {
    // Exhausts all 60 attempts spaced by 500ms
    let probes = 0
    const openedUrls: string[] = []
    const device = {
      ...noDevice,
      open: async (url: string) => {
        openedUrls.push(url)
        return true
      },
    }
    const failFiber = yield* openWhenAnsweringEffect("http://127.0.0.1:7777", device, {
      probe: async () => {
        probes++
        return false
      },
    }).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(59 * 500 - 1))
    assert.equal(failFiber.pollUnsafe(), undefined)

    yield* TestClock.adjust(Duration.millis(1))
    const failed = yield* Fiber.join(failFiber)
    assert.equal(failed, false)
    assert.equal(probes, 60)
    assert.deepEqual(openedUrls, [])

    // Succeeds on 4th attempt, opens once, and makes zero further probes
    let okProbes = 0
    const okFiber = yield* openWhenAnsweringEffect("http://127.0.0.1:7777", device, {
      probe: async () => {
        okProbes++
        return okProbes === 4
      },
    }).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(3 * 500))
    const ok = yield* Fiber.join(okFiber)
    assert.equal(ok, true)
    assert.equal(okProbes, 4)
    assert.deepEqual(openedUrls, ["http://127.0.0.1:7777"])

    yield* TestClock.adjust(Duration.millis(10_000))
    assert.equal(okProbes, 4)
  }),
)

it.effect("reachEffect & servingEffect: non-100ms patience clamps final sleep and never accepts past deadline", () =>
  Effect.gen(function* () {
    let availableAt200 = false
    const reachFiber = yield* reachEffect(
      { data: "/tmp/tavern-virtual", fake: false },
      {
        patience: 150,
        deps: {
          announced: async () => (availableAt200 ? { pid: 1234, url: "http://127.0.0.1:7777" } : undefined),
          holder: async () => 1234,
          remote: async () => ({ close() {} }) as CliHost,
        },
      },
    ).pipe(Effect.exit, Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(149))
    assert.equal(reachFiber.pollUnsafe(), undefined)

    yield* TestClock.adjust(Duration.millis(1))
    const reachExit = yield* Fiber.join(reachFiber)
    assert.ok(Exit.isFailure(reachExit))

    const servingFiber = yield* servingEffect("/tmp/tavern-virtual", 150, {
      announced: async () => (availableAt200 ? { pid: 1234, url: "http://127.0.0.1:7777" } : undefined),
      holder: async () => 1234,
    }).pipe(Effect.forkChild)

    yield* TestClock.adjust(Duration.millis(149))
    assert.equal(servingFiber.pollUnsafe(), undefined)

    yield* TestClock.adjust(Duration.millis(1))
    const addr = yield* Fiber.join(servingFiber)
    assert.equal(addr, undefined)
    availableAt200 = true
    yield* TestClock.adjust(Duration.millis(50))
  }),
)

it("start removes SIGINT and SIGTERM listeners after normal AbortSignal shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-start-signals-"))
  const beforeSigint = process.listenerCount("SIGINT")
  const beforeSigterm = process.listenerCount("SIGTERM")
  const ac = new AbortController()
  let registered = false
  const device = {
    ...noDevice,
    keepAwake: () => {
      // Trigger shutdown on the next tick once start reaches awaitStopSignal and registers SIGINT/SIGTERM.
      setImmediate(() => {
        registered = process.listenerCount("SIGINT") > beforeSigint && process.listenerCount("SIGTERM") > beforeSigterm
        ac.abort()
      })
      return () => {}
    },
  }
  try {
    await start(
      { data: dir, fake: true, port: 0, bind: "127.0.0.1", lang: "en", log: "quiet", version: "test", hosts: [] },
      {
        signal: ac.signal,
        device,
        screen: { write: () => {}, columns: 80, live: false, color: false },
      },
    )
    assert.equal(registered, true)
    assert.equal(process.listenerCount("SIGINT"), beforeSigint)
    assert.equal(process.listenerCount("SIGTERM"), beforeSigterm)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
