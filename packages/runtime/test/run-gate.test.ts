// The run gate (run-gate.ts) against a toy conversation: a run that writes one node to its store, streams parts into
// it, may ask one question, and lands it done or stopped, each step held until the test lets it go. One run at a time;
// the starter reads the run's id first; a late attach reads the snapshot, then what comes after; a stop withdraws a run
// that has written nothing and halts one that has, read from the store at the stop, never from the events; a stop, a
// cut or an answer that names another run reaches nothing; a failure nobody heard waits for the next attach; and a
// question asked with nobody to answer is answered none at once, while one asked of someone who answers waits through
// that answerer leaving, for the next attach, until it is answered or the run stops or ends.
import { it } from "@effect/vitest"
import { Cause, Effect, Fiber, Option, Queue, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { Busy, makeRunGate, RunOver, type GateOut, type RunEnd } from "../src/run-gate.ts"
import type { RunSignal } from "../src/run-signal.ts"

type Cmd = {
  readonly parts: readonly string[]
  readonly ask?: string
  readonly beforeAsk?: true
  readonly fail?: true
}
type Ev =
  | { readonly kind: "wrote"; readonly node: number }
  | { readonly kind: "part"; readonly text: string }
  | { readonly kind: "cut"; readonly index: number }
  | { readonly kind: "asked"; readonly answer: string | null }
  | { readonly kind: "landed"; readonly status: string }
type Snap = { readonly node?: number; readonly text: string; readonly answer?: string | null }
type Fault = { readonly kind: "error"; readonly text: string; readonly cause: Cause.Cause<unknown> }
type Out = GateOut<Ev, Fault, string>

/** The next macrotask: the gate's fibers run on the default runtime, beside the test's. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const until = (what: string, ok: () => boolean, left = 500): Effect.Effect<void> =>
  ok()
    ? Effect.void
    : left === 0
      ? Effect.sync(() => assert.fail(`never: ${what}`))
      : tick.pipe(Effect.andThen(Effect.suspend(() => until(what, ok, left - 1))))

const toy = (options?: { readonly subscriberCapacity?: number }) => {
  const store = { next: 0, nodes: new Map<number, { text: string; status: string }>() }
  const permits = Effect.runSync(Queue.unbounded<void>())
  const step = Queue.take(permits)
  const ends: RunEnd[] = []
  let settles = 0
  const gate = makeRunGate(
    {
      signal: (s: RunSignal<string, string>) => s,
      run: (cmd: Cmd, signal) =>
        Stream.callback<Ev, string>((q) =>
          Effect.gen(function* () {
            yield* step // held before the write
            const id = store.next++
            const node = { text: "", status: "pending" }
            store.nodes.set(id, node)
            yield* step // held between the write and the event that reports it
            yield* Queue.offer(q, { kind: "wrote", node: id })
            yield* Effect.forEach(cmd.parts, (text, index) =>
              signal.stopped()
                ? Effect.void
                : Effect.raceFirst(
                    Effect.raceFirst(
                      step.pipe(Effect.as("go" as const)),
                      signal.listen(`part:${index}`).pipe(Effect.as("cut" as const)),
                    ),
                    signal.onStop.pipe(Effect.as("stop" as const)),
                  ).pipe(
                    Effect.flatMap((next) => {
                      if (next === "stop") return Effect.void
                      if (next === "cut") return Queue.offer(q, { kind: "cut", index })
                      node.text += text
                      return Queue.offer(q, { kind: "part", text })
                    }),
                  ),
            )
            if (cmd.ask !== undefined && !signal.stopped()) {
              if (cmd.beforeAsk) yield* step
              const answer = yield* signal.ask(cmd.ask)
              yield* Queue.offer(q, { kind: "asked", answer: Option.getOrNull(answer) })
            }
            if (cmd.fail) return yield* Queue.fail(q, "boom")
            node.status = signal.stopped() ? "stopped" : "done"
            yield* Queue.offer(q, { kind: "landed", status: node.status })
            yield* Queue.end(q)
          }),
        ),
      initial: (): Snap => ({ text: "" }),
      reduce: (s: Snap, e: Ev): Snap =>
        e.kind === "wrote"
          ? { ...s, node: e.node }
          : e.kind === "part"
            ? { ...s, text: s.text + e.text }
            : e.kind === "asked"
              ? { ...s, answer: e.answer }
              : s,
      written: () => {
        const next = store.next
        return () => store.next !== next
      },
      fault: (s: Snap, _at: number, cause: Cause.Cause<unknown>): Fault => ({ kind: "error", text: s.text, cause }),
      ended: (_cmd: Cmd, how: RunEnd) => void ends.push(how),
    },
    () => {
      settles++
    },
    options,
  )
  return {
    gate,
    store,
    ends,
    settles: () => settles,
    release: (n = 1) => {
      for (let i = 0; i < n; i++) Queue.offerUnsafe(permits, undefined)
    },
    /** A subscriber reading in its own fiber: what it has read so far, and its end. */
    read: (events: Stream.Stream<Out>) => {
      const seen: Out[] = []
      const fiber = Effect.runFork(Stream.runForEach(events, (e) => Effect.sync(() => void seen.push(e))))
      return { seen, fiber, done: Fiber.join(fiber).pipe(Effect.as(seen)) }
    },
  }
}
const kinds = (seen: readonly Out[]) => seen.map((e) => e.kind)

it.effect("the starter reads the run's id first, then its events, folded into the snapshot; the run ends done", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a", "b"] }))
    const id = t.gate.current!.id
    t.release(4)
    const seen = yield* starter.done
    assert.deepEqual(seen[0], { kind: "run", runId: id })
    assert.deepEqual(kinds(seen), ["run", "wrote", "part", "part", "landed"])
    assert.deepEqual([t.gate.current, t.gate.pinned, t.ends, t.settles()], [undefined, false, ["done"], 1])
    assert.deepEqual(t.store.nodes.get(0), { text: "ab", status: "done" })
  }),
)

it.effect("a second run while one is in flight is Busy, and the conversation is free once it ends", () =>
  Effect.gen(function* () {
    const t = toy()
    const first = t.read(t.gate.begin({ parts: [] }))
    assert.throws(() => t.gate.begin({ parts: [] }), Busy)
    t.release(2)
    yield* first.done
    const second = t.read(t.gate.begin({ parts: [] }))
    t.release(2)
    const seen1 = yield* second.done
    assert.deepEqual(kinds(seen1), ["run", "wrote", "landed"])
    assert.equal(t.store.next, 2)
  }),
)

it.effect("a late attach reads the snapshot so far, then only what comes after", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a", "b"] }))
    t.release(3)
    yield* until("the first part folded", () => t.gate.current?.snapshot.text === "a")
    const at = t.gate.attach()!
    assert.deepEqual([at.runId, at.snapshot, at.asks], [t.gate.current!.id, { node: 0, text: "a" }, []])
    const late = t.read(at.events)
    t.release(1)
    const seen2 = yield* late.done
    assert.deepEqual(kinds(seen2), ["part", "landed"])
    const seen3 = yield* starter.done
    assert.deepEqual(kinds(seen3), ["run", "wrote", "part", "part", "landed"])
    assert.equal(t.gate.attach(), undefined, "idle: nothing to attach to")
  }),
)

it.effect("a stop before the run writes anything withdraws it: nothing written, the conversation free at once", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a"] }))
    assert.equal(t.gate.stop(), "withdrawn")
    assert.deepEqual([t.gate.current, t.ends], [undefined, ["withdrawn"]])
    const seen4 = yield* starter.done
    assert.deepEqual(kinds(seen4), ["run"])
    t.release(5)
    yield* tick
    assert.equal(t.store.next, 0, "the withdrawn run's fiber never reached its write")
    const next = t.read(t.gate.begin({ parts: [] }))
    t.release(2)
    yield* next.done
    assert.equal(t.store.next, 1)
  }),
)

it.effect("a stop at the write boundary halts: the store has the write, its event has not reached the gate", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a", "b"] }))
    t.release(1)
    yield* until("the store written", () => t.store.next === 1)
    assert.equal(t.gate.current!.snapshot.node, undefined, "the event is still held")
    assert.equal(t.gate.stop(), "halted")
    assert.notEqual(t.gate.current, undefined, "a halted run holds the conversation until its fiber ends")
    assert.throws(() => t.gate.begin({ parts: [] }), Busy)
    t.release(1)
    const seen5 = yield* starter.done
    assert.deepEqual(kinds(seen5), ["run", "wrote", "landed"])
    assert.deepEqual([t.store.nodes.get(0), t.ends], [{ text: "", status: "stopped" }, ["halted"]])
  }),
)

it.effect.prop(
  "wherever a stop falls, it withdraws exactly the run that wrote nothing, halts one that did, and misses one over",
  { held: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })) },
  ({ held }) =>
    Effect.gen(function* () {
      const t = toy()
      const starter = t.read(t.gate.begin({ parts: ["a", "b"] }))
      t.release(held)
      yield* tick
      yield* tick
      const before = t.store.next
      const over = t.gate.current === undefined
      const stopped = t.gate.stop()
      t.release(10)
      yield* starter.done
      assert.equal(stopped, over ? null : before === 0 ? "withdrawn" : "halted")
      assert.equal(t.store.next, before, "nothing is written after the stop")
      if (stopped === "halted") assert.equal(t.store.nodes.get(0)!.status, "stopped")
      assert.deepEqual(t.ends, [stopped ?? "done"])
    }),
)

it.effect(
  "a stop, a cut, an answer or a follow naming a run that ended reaches nothing, also while the next runs",
  () =>
    Effect.gen(function* () {
      const t = toy()
      const first = t.read(t.gate.begin({ parts: [] }))
      const a = t.gate.current!.id
      t.release(2)
      yield* first.done
      assert.equal(t.gate.stop(a), null)
      assert.throws(() => t.gate.send("part:0", a), RunOver)
      const second = t.read(t.gate.begin({ parts: ["x"] }))
      const b = t.gate.current!.id
      assert.notEqual(b, a)
      t.release(2)
      yield* until("the second run at its part", () => t.gate.current?.snapshot.node === 1)
      assert.equal(t.gate.stop(a), null)
      assert.throws(() => t.gate.send("part:0", a), RunOver)
      assert.throws(() => t.gate.answer("1", "yes", a), RunOver)
      assert.throws(() => t.gate.follow(a), RunOver)
      t.release(1)
      const seen6 = yield* second.done
      assert.deepEqual(kinds(seen6), ["run", "wrote", "part", "landed"])
      assert.deepEqual(t.ends, ["done", "done"])
    }),
)

it.effect("a cut reaches the piece listening at its address, and nothing listens at any other", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a", "b"] }))
    t.release(2)
    yield* until("the run at its first part", () => t.gate.current?.snapshot.node === 0)
    assert.equal(t.gate.send("part:1"), false, "the second part is not listening yet")
    assert.equal(t.gate.send("part:0"), true)
    t.release(1)
    const seen7 = yield* starter.done
    assert.deepEqual(kinds(seen7), ["run", "wrote", "cut", "part", "landed"])
    assert.equal(t.store.nodes.get(0)!.text, "b")
  }),
)

it.effect("a failure nobody heard reaches the next attach, once; a heard one does not; a new run clears it", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: ["a"], fail: true }))
    t.release(2)
    yield* until("the node folded", () => t.gate.current?.snapshot.node === 0)
    yield* Fiber.interrupt(starter.fiber) // the response goes; the run does not
    t.release(1)
    yield* until("the run over", () => t.gate.current === undefined)
    assert.deepEqual([t.gate.pendingFailure, t.gate.pinned, t.ends], [true, true, ["failed"]])
    const at = t.gate.attach()!
    assert.deepEqual([at.runId, at.snapshot], [null, { node: 0, text: "a" }])
    const told = yield* Stream.runCollect(at.events)
    assert.deepEqual(
      told.map((e) => e.kind === "error" && [e.text, Cause.squash(e.cause)]),
      [["a", "boom"]],
    )
    assert.deepEqual([t.gate.attach(), t.gate.pinned], [undefined, false])

    const heard = t.read(t.gate.begin({ parts: [], fail: true }))
    t.release(2)
    const seen10 = yield* heard.done
    assert.equal(seen10.at(-1)?.kind, "error")
    assert.equal(t.gate.pendingFailure, false, "heard by its starter")

    const unheard = t.read(t.gate.begin({ parts: ["a"], fail: true }))
    t.release(2)
    yield* until("at its part", () => t.gate.current?.snapshot.node !== undefined)
    yield* Fiber.interrupt(unheard.fiber)
    t.release(1)
    yield* until("the run over", () => t.gate.current === undefined)
    assert.equal(t.gate.pendingFailure, true)
    const next = t.read(t.gate.begin({ parts: [] }))
    assert.equal(t.gate.pendingFailure, false, "a new run clears it")
    t.release(2)
    yield* next.done
  }),
)

it.effect("a question waits for one who answers; an attach carries it; the first answer reaches the run", () =>
  Effect.gen(function* () {
    const t = toy()
    const starter = t.read(t.gate.begin({ parts: [], ask: "may I?" }, { answers: true }))
    const id = t.gate.current!.id
    t.release(2)
    // a question goes out at once, and the write before it may still be on its way into the snapshot
    yield* until(
      "the question open, the write folded",
      () => kinds(starter.seen).includes("ask") && t.gate.current?.snapshot.node === 0,
    )
    const at = t.gate.attach()!
    assert.deepEqual(at.asks, [{ ask: "1", question: "may I?" }])
    assert.equal(t.gate.answer("1", "yes", id), true)
    assert.equal(t.gate.answer("1", "no"), false, "closed already")
    const late = t.read(at.events)
    const seen = yield* starter.done
    assert.deepEqual(
      seen.filter((e) => e.kind === "ask" || e.kind === "answered" || e.kind === "asked"),
      [
        { kind: "ask", runId: id, ask: "1", question: "may I?" },
        { kind: "answered", runId: id, ask: "1", answered: true },
        { kind: "asked", answer: "yes" },
      ],
    )
    const seen8 = yield* late.done
    assert.deepEqual(kinds(seen8), ["answered", "asked", "landed"])
  }),
)

it.effect("fail closed: asked with no one who answers, or stopped while open, and the question is answered none", () =>
  Effect.gen(function* () {
    // nobody who answers: a subscriber that only reads (a log, an MCP caller that cannot be asked)
    const t = toy()
    yield* Stream.runHead(t.gate.begin({ parts: [], ask: "may I?" }, { answers: true }))
    const reader = t.read(t.gate.follow())
    t.release(2)
    const read = yield* reader.done
    assert.deepEqual(read.at(-2), { kind: "asked", answer: null })
    assert.ok(!kinds(read).includes("ask"), "never opened")

    // a stop while it is open
    const stopped = t.read(t.gate.begin({ parts: [], ask: "may I?" }, { answers: true }))
    t.release(2)
    yield* until("the question open", () => kinds(stopped.seen).includes("ask"))
    assert.equal(t.gate.stop(), "halted")
    assert.equal(t.gate.attach()?.asks.length, 0)
    const after = yield* stopped.done
    assert.deepEqual(after.at(-1), { kind: "landed", status: "stopped" })
    assert.ok(after.some((e) => e.kind === "answered" && !e.answered))
    assert.deepEqual(t.ends, ["done", "halted"])
  }),
)

it.effect("a question outlives its answerer's stream: the next attach carries it and its answer reaches the run", () =>
  Effect.gen(function* () {
    const t = toy()
    const asker = t.read(t.gate.begin({ parts: [], ask: "may I?" }, { answers: true }))
    const id = t.gate.current!.id
    t.release(2)
    yield* until("the question open", () => kinds(asker.seen).includes("ask"))
    // the phone's stream drops: nobody who answers is subscribed now, and the question waits on
    yield* Fiber.interrupt(asker.fiber)
    yield* tick
    const back = t.gate.attach({ answers: true })!
    assert.deepEqual([back.runId, back.asks], [id, [{ ask: "1", question: "may I?" }]])
    const resumed = t.read(back.events)
    assert.equal(t.gate.answer("1", "yes", id), true)
    const seen = yield* resumed.done
    assert.deepEqual(
      seen.filter((e) => e.kind === "answered" || e.kind === "asked"),
      [
        { kind: "answered", runId: id, ask: "1", answered: true },
        { kind: "asked", answer: "yes" },
      ],
    )
    assert.deepEqual(t.ends, ["done"])

    // left open with nobody there, it ends with the run: an abort answers it none
    const dropped = t.read(t.gate.begin({ parts: [], ask: "may I?" }, { answers: true }))
    t.release(2)
    yield* until("the question open", () => kinds(dropped.seen).includes("ask"))
    yield* Fiber.interrupt(dropped.fiber)
    assert.equal(t.gate.attach()?.asks.length, 1)
    t.gate.abort()
    assert.deepEqual(t.ends, ["done", "aborted"])
  }),
)

it.effect("abort ends the run in flight at once; close ends it and awaits its fiber", () =>
  Effect.gen(function* () {
    const t = toy()
    const aborted = t.read(t.gate.begin({ parts: ["a"], ask: "may I?" }, { answers: true }))
    t.release(2)
    yield* until("at its part", () => t.gate.current?.snapshot.node === 0)
    t.gate.abort()
    assert.deepEqual([t.gate.current, t.gate.pinned, t.ends], [undefined, false, ["aborted"]])
    const seen9 = yield* aborted.done
    assert.ok(!kinds(seen9).includes("part"), "nothing streamed past where it got")
    assert.equal(t.store.nodes.get(0)!.text, "")

    const closing = t.read(t.gate.begin({ parts: ["a"] }))
    t.release(2)
    yield* until("at its part", () => t.gate.current?.snapshot.node === 1)
    yield* t.gate.close
    assert.deepEqual([t.gate.current, t.ends], [undefined, ["aborted", "aborted"]])
    yield* closing.done
  }),
)

it.effect("a stalled slow subscriber is evicted without blocking the producer or healthy subscribers", () =>
  Effect.gen(function* () {
    const t = toy({ subscriberCapacity: 3 })
    const parts = ["a", "b", "c", "d", "e", "f"]
    // Stalled subscriber: never pulls from its stream, and claims `answers: true`.
    const stalled = t.gate.begin({ parts, ask: "still there?" }, { answers: true })
    // Healthy concurrent subscriber: drains every event as it arrives (read-only, answers: false).
    const healthy = t.read(t.gate.follow())
    yield* Effect.forEach(
      Array.from({ length: 2 + parts.length }),
      () => Effect.sync(() => t.release(1)).pipe(Effect.andThen(tick)),
      { discard: true },
    )
    const seen = yield* healthy.done
    // Producer finished cleanly, healthy subscriber saw every part + fail-closed ask + landed!
    assert.deepEqual(t.store.nodes.get(0), { text: "abcdef", status: "done" })
    assert.deepEqual(t.ends, ["done"])
    assert.ok(
      seen.some((e) => e.kind === "asked" && e.answer === null),
      "evicted answerer must fail closed",
    )
    assert.deepEqual(
      seen.filter((e) => e.kind === "part").map((e) => e.text),
      parts,
    )
    // Reading the evicted slow subscriber terminates with interrupt rather than pretending clean completion.
    const stalledFiber = yield* Effect.forkChild(Stream.runCollect(stalled))
    const exit = yield* Fiber.await(stalledFiber)
    assert.equal(exit._tag, "Failure")
    assert.equal(Cause.hasInterruptsOnly(exit.cause), true)
  }),
)

it.effect("ask fails closed when broadcasting the ask itself evicts the sole answering subscriber", () =>
  Effect.gen(function* () {
    // Queue holds exactly 2 events (`run` + `wrote`). Holding at `beforeAsk` until `wrote` is broadcast guarantees
    // `stalled` is 2/2 full with `answerers === 1` when `ask()` enters, so offering `ask` itself triggers eviction.
    const t = toy({ subscriberCapacity: 2 })
    const stalled = t.gate.begin({ parts: [], ask: "hear me?", beforeAsk: true }, { answers: true })
    const healthy = t.read(t.gate.follow())
    t.release(2)
    yield* until("wrote broadcast into stalled queue", () => t.gate.current?.snapshot.node === 0)
    // Now release `beforeAsk`: `ask()` enters with `answerers === 1`, broadcasts `ask`, evicts `stalled`, fails closed.
    t.release(1)
    const seen = yield* healthy.done
    assert.deepEqual(t.ends, ["done"])
    assert.ok(
      seen.some((e) => e.kind === "asked" && e.answer === null),
      "ask undelivered to any answerer must fail closed immediately instead of stranding the run",
    )
    const stalledFiber = yield* Effect.forkChild(Stream.runCollect(stalled))
    const exit = yield* Fiber.await(stalledFiber)
    assert.equal(exit._tag, "Failure")
    assert.equal(Cause.hasInterruptsOnly(exit.cause), true)
  }),
)
