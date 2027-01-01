import { test } from "vite-plus/test"
import { ProductId, RunId } from "@effect-tavern/runtime/src/ids.ts"
import { fake, type FakeCall } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { prose } from "@effect-tavern/runtime/src/journal.ts"
import { Effect, Fiber, Stream } from "effect"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { makeTurn } from "@effect-tavern/runtime/src/story-turn.ts"
import { collect, parseSse, withServer } from "./helpers.ts"
// The player's Stop at every point of a run, a skip of one stage while another runs beside it, and the run's id: a
// stop or skip that names a run reaches that run or nothing, however late it comes. Each point is held by a gate on the
// model's call (no timers): the run is stopped there, then the gate opens. The run's node is written before any call,
// so every point is after it and the run is halted: the node lands `stopped` with what narrate wrote (none before its
// first words), what was cut leaves no outcome, its call is filed under the node as cancelled, and no model is asked
// anything after the stop. The story stays the run's until its fiber ends, and the node's status is the run's to write.

const card: Card = {
  ...full,
  lore: full.lore.map((e) => (e.id === "secret" ? { ...e, offer: { all: [] } } : e)),
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
  theaters: [
    ...(full.theaters ?? []),
    {
      id: ProductId.make("options"),
      text: "Options.",
      schema: { type: "array", items: { type: "string" }, maxItems: 4 },
      on: true,
    },
  ],
  passages: [{ when: { all: [] }, note: "次日。", boundary: "chapter" }],
}
const FIRST = "第一稿：不是这样而是那样。".repeat(24)
const canned = { notes: "N", options: ["A", "B"], people: [], scene: { place: "P", present: [] } }

/** Where a call is held, distinguishing the three record-phase tasks. */
type Point = "lookup" | "narrate" | "polish" | "record" | "theater" | "passage"
const pointOf = (o: FakeCall, sawRecord = false): Point => {
  const d = readStage(o)
  // one turn leaves too few scenes for sleep-time motifs: nothing off-stage is asked
  assert.notEqual(d.phase, "direct")
  if (d.phase !== "record") return sawRecord ? "passage" : (d.phase as Exclude<typeof d.phase, "direct">)
  return Object.hasOwn(d.schemas ?? {}, "state") ? "record" : "theater"
}

/** A gate: the call that reaches it says so, and waits until it opens. */
const gate = () => {
  const entered = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  return { entered: entered.promise, enter: entered.resolve, open: () => opened.resolve(), wait: opened.promise }
}

/** The story's model, its calls counted, held at the gates named. `after: true` holds a narration after its first
 *  words instead of before them. */
const story = (
  gates: Partial<Record<Point, ReturnType<typeof gate> & { after?: boolean }>>,
  scene: { fail?: Point } = {},
) => {
  let asked = 0
  let settled = false
  const log: Point[] = []
  const model = fake((o) => {
    const d = readStage(o)
    if (pointOf(o, settled) === scene.fail) throw new Error("scripted failure")
    if (d.phase === "narrate") return { text: FIRST }
    return defaultAnswer(d, canned)
  })
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const generate = sdk.doGenerate.bind(sdk)
  const stream = sdk.doStream.bind(sdk)
  // Record streams as an agent. Both transports must mark the boundary before a passage starts.
  const entering = (o: FakeCall) => {
    asked++
    const pt = pointOf(o, settled)
    if (pt === "record") settled = true
    log.push(pt)
    return gates[pt]
  }
  sdk.doGenerate = async (o) => {
    const g = entering(o)
    if (g) {
      g.enter()
      await g.wait
    }
    return generate(o)
  }
  sdk.doStream = async (o) => {
    const g = entering(o)
    if (g && !g.after) {
      g.enter()
      await g.wait
    }
    const r = await stream(o)
    if (!g?.after) return r
    let words = 0
    return {
      ...r,
      stream: r.stream.pipeThrough(
        new TransformStream({
          // the first words go through; the next wait at the gate
          async transform(chunk, out) {
            if (chunk.type === "text-delta" && ++words === 2) {
              g.enter()
              await g.wait
            }
            out.enqueue(chunk)
          },
        }),
      ),
    }
  }
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  lib.cards.install(card, { via: "file" })
  const id = lib.stories.create(card.id)
  return { lib, data, id, asked: () => asked, log }
}

const points: readonly { at: Point; after?: boolean }[] = [
  { at: "lookup" },
  { at: "narrate" },
  { at: "narrate", after: true },
  { at: "polish" },
  { at: "record" },
  { at: "theater" },
  { at: "passage" },
]

test("a Stop at every point of a run halts it on the node written before any call, and nothing is asked after it", async () => {
  for (const { at, after } of points) {
    const label = `${at}${after ? " (after its first words)" : ""}`
    const g = { ...gate(), after }
    const { lib, data, id, asked, log } = story({ [at]: g })
    try {
      const s = lib.session(id)
      const root = s.log.head
      // held after its first words: the stop comes once those words reached the run's listeners
      const heard = Promise.withResolvers<void>()
      let armed = false
      const run = collect(
        lib.submit(id, { kind: "advance", input: { text: "我拔剑。" } }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "stage" && e.phase === "narrate") armed = true
              if (e.kind === "delta" && armed) heard.resolve()
            }),
          ),
        ),
      )
      const reached = await Promise.race([g.entered.then(() => true), run.then(() => false)])
      assert.ok(reached, `${label}: run ended before the gate, asked ${log.join()}`)
      if (after) await heard.promise
      const before = new Set(s.log.nodes.keys())
      const at0 = asked()
      assert.equal(lib.stop(id), "halted", label)
      const events = await run
      g.open()
      assert.equal(asked(), at0, `${label}: no model asked after the stop ${log.join()}`)
      assert.ok(
        events.every((e) => e.kind !== "error"),
        label,
      )
      assert.equal(lib.turn(id).busy, null, label)
      assert.equal(s.log.nodes.size, before.size, label)
      const versions = [...s.log.nodes.values()].filter((t) => t.parent === root)
      const turn = versions.at(-1)!
      // nothing the stop cut or kept from starting wrote an outcome (record and theater run side by side, so a stop in
      // one cuts the other; a passage starts only after both), and no passage child landed
      const settling = at === "record" || at === "theater"
      if (at !== "passage") {
        assert.equal(turn.stages?.passage, undefined, label)
        if (!settling) assert.deepEqual([turn.stages?.record, turn.stages?.theater], [undefined, undefined], label)
      }
      // a passage is its own node, written before its first call: stopped there, it stands with no prose
      const passage = [...s.log.nodes.values()].find((t) => t.passage)
      if (at === "passage")
        assert.deepEqual(
          [turn.stages?.passage?.status, passage?.parent, passage?.proseStatus, passage?.reply],
          ["committed", turn.id, "stopped", []],
          label,
        )
      else assert.equal(passage, undefined, label)
      const filed = Object.values(lib.calls(id).list()).flat()
      switch (at) {
        case "lookup":
          assert.deepEqual(
            [versions.length, turn.proseStatus, turn.reply, turn.stages?.lookup],
            [1, "stopped", [], undefined],
            label,
          )
          break
        case "passage":
          break // the passage's own node, above
        case "narrate":
          assert.deepEqual(
            [versions.length, turn.proseStatus, FIRST.startsWith(prose(turn))],
            [1, "stopped", true],
            label,
          )
          break
        case "polish":
        case "record":
        case "theater":
          assert.equal(turn.stages?.[at], undefined, label)
      }
      // the call the stop cut is filed with the node, said cancelled (a halted narration lands what it wrote)
      const phase = ["record", "theater"].includes(at) ? "record" : at === "passage" ? "lookup" : at
      if (!after)
        assert.ok(
          filed.some(
            (c) =>
              c.phase === phase &&
              (at !== "record" || (!c.product && c.execution === "agent")) &&
              (at !== "theater" || c.product === "options") &&
              (c.out as { status?: string } | undefined)?.status === "cancelled",
          ),
          `${label}: ${JSON.stringify(filed.map((c) => [c.phase, c.out]))}`,
        )
    } finally {
      g.open()
      data.close()
    }
  }
})

test("a Stop while a record runs again leaves the record failed as it was, and asks nothing after", async () => {
  const gates: Partial<Record<Point, ReturnType<typeof gate>>> = {}
  const scene = { fail: "record" as Point | undefined }
  const { lib, data, id, asked } = story(gates, scene)
  try {
    const s = lib.session(id)
    await collect(lib.submit(id, { kind: "advance", input: { text: "我拔剑。" } }))
    const node = [...s.log.nodes.values()].find((t) => t.stages?.record?.status === "failed")!
    assert.ok(node)
    const was = JSON.stringify(node)
    scene.fail = undefined
    const g = (gates.record = gate())
    const run = collect(lib.submit(id, { kind: "runStage", node: node.id, stage: "record" }))
    await g.entered
    const at0 = asked()
    assert.equal(lib.stop(id), "halted")
    await run
    g.open()
    assert.equal(asked(), at0)
    assert.equal(JSON.stringify(s.log.nodes.get(node.id)), was)
    const filed = lib.calls(id).get(node.id)
    assert.ok(
      filed.some((c) => c.phase === "record" && (c.out as { status?: string } | undefined)?.status === "cancelled"),
    )
  } finally {
    for (const g of Object.values(gates)) g.open()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("skipping the record while it runs beside a theater cuts the record alone; the theater lands", async () => {
  const record = gate()
  const theater = gate()
  const { lib, data, id } = story({ record, theater })
  try {
    const s = lib.session(id)
    await collect(lib.submit(id, { kind: "greet" }))
    const root = s.log.head
    const run = collect(lib.submit(id, { kind: "advance", input: { text: "我拔剑。" } }))
    await Promise.all([record.entered, theater.entered])
    const turn = [...s.log.nodes.values()].filter((t) => t.parent === root).at(-1)!
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: [...s.log.nodes.keys()][0], stage: "record" }), {
      _tag: "tavern/Busy",
    })
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: turn.id, stage: "polish" }), { _tag: "tavern/Busy" })
    const skipped = await collect(lib.submit(id, { kind: "skipStage", node: turn.id, stage: "record" }))
    assert.deepEqual(
      skipped.slice(-2).map((e) => e.kind),
      ["change", "synced"],
    )
    assert.equal(s.log.nodes.get(turn.id)!.stages?.record?.status, "skipped")
    theater.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    const done = s.log.nodes.get(turn.id)!
    assert.deepEqual([done.stages?.record?.status, done.theaters.options], ["skipped", canned.options])
    assert.deepEqual(done.stages?.theater, { status: "committed" })
    // a record skipped opens no passage
    assert.ok(![...s.log.nodes.values()].some((t) => t.passage))
    const calls = lib.calls(id).get(turn.id)
    const settlement = calls.find((c) => c.phase === "record" && !c.product)
    assert.equal(settlement?.execution, "agent")
    assert.equal((settlement?.out as { status?: string } | undefined)?.status, "cancelled")
    assert.ok(calls.some((c) => c.product === "options" && !c.fault))
  } finally {
    record.open()
    theater.open()
    data.close()
  }
})

test("a stop answers halted the moment the run's node is written, before the run's events reach the turn", async () => {
  // Hold the run's first change (the node written pending) inside `observe`, between the session and story-turn.ts's
  // `track()`: the log, not the events, says the node is written, so the stop halts the run and the node lands stopped.
  const changeHeld = gate()
  const { lib, data, id } = story({})
  try {
    const s = lib.session(id)
    const root = s.log.head
    let held = false
    const turn = makeTurn(s, (_a, events) =>
      events.pipe(
        Stream.tap((e) => {
          if (e.kind === "change" && !held) {
            held = true
            changeHeld.enter()
            return Effect.promise(() => changeHeld.wait)
          }
          return Effect.void
        }),
      ),
    )
    const run = collect(turn.start({ kind: "advance", input: { text: "我拔剑。" } }))
    await changeHeld.entered
    assert.equal(turn.attach()?.node, undefined)
    assert.equal(turn.stop(), "halted")
    changeHeld.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    const versions = [...s.log.nodes.values()].filter((t) => t.parent === root)
    assert.deepEqual(
      versions.map((t) => t.proseStatus),
      ["stopped"],
    )
  } finally {
    changeHeld.open()
    data.close()
  }
})

test("a stop before the run's node is written withdraws it: nothing is written and the story is free at once", async () => {
  // the action's events held before the session's stream starts: the run has written nothing yet
  const opened = gate()
  const { lib, data, id, asked } = story({})
  try {
    const s = lib.session(id)
    const was = JSON.stringify([...s.log.nodes.values()])
    const turn = makeTurn(s, (_a, events) => Stream.unwrap(Effect.promise(() => opened.wait).pipe(Effect.as(events))))
    const run = collect(turn.start({ kind: "advance", input: { text: "第一句" } }))
    assert.equal(turn.stop(), "withdrawn")
    assert.equal(turn.busy, null)
    opened.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    assert.deepEqual([JSON.stringify([...s.log.nodes.values()]), asked()], [was, 0])
  } finally {
    opened.open()
    data.close()
  }
})

test("a halted run holds the story until its fiber ends, and the node's status is the run's to write", async () => {
  const g = gate()
  const { lib, data, id } = story({ lookup: g })
  try {
    const s = lib.session(id)
    const root = s.log.head
    const first = collect(lib.submit(id, { kind: "advance", input: { text: "第一句" } }))
    await g.entered
    const node = s.log.head!
    assert.equal(lib.stop(id), "halted")
    // the story is the run's until its fiber ends: the run writes the node stopped on its way out
    assert.notEqual(lib.turn(id).busy, null)
    assert.throws(() => lib.submit(id, { kind: "advance", parent: root, input: { text: "第二句" } }), {
      _tag: "tavern/Busy",
    })
    const e1 = await first
    g.open()
    assert.ok(e1.every((e) => e.kind !== "error"))
    assert.equal(lib.turn(id).busy, null)
    assert.deepEqual([s.log.nodes.get(node)!.proseStatus, s.log.nodes.get(node)!.reply], ["stopped", []])
    const e2 = await collect(lib.submit(id, { kind: "advance", parent: root, input: { text: "第二句" } }))
    assert.ok(e2.every((e) => e.kind !== "error"))
    const children = [...s.log.nodes.values()].filter((t) => t.parent === root)
    assert.deepEqual(
      children.map((t) => [t.input.text, t.proseStatus]),
      [
        ["第一句", "stopped"],
        ["第二句", "generated"],
      ],
    )
  } finally {
    g.open()
    data.close()
  }
})

test("unheard failure after subscriber disconnects is retained for the next attach()", async () => {
  const g = gate()
  const { lib, data, id } = story({ narrate: g }, { fail: "narrate" })
  try {
    const stream = lib.submit(id, { kind: "advance", input: { text: "测试断开" } })
    // Start consuming then disconnect (interrupt) as soon as narrate starts
    const sub = Effect.runFork(Stream.runDrain(stream))
    await g.entered
    await Effect.runPromise(Fiber.interrupt(sub))
    g.open()
    // Wait for the run to fail and finish
    while (lib.turn(id).busy !== null) await new Promise((r) => setTimeout(r, 5))
    assert.equal(lib.turn(id).pendingFailure, true)
    const attached = lib.turn(id).attach()
    assert.ok(attached)
    assert.equal(attached.phase, null)
    const errs = await collect(attached.events)
    assert.equal(errs.length, 1)
    assert.equal(errs[0].kind, "error")
    assert.equal(lib.turn(id).pendingFailure, false)
  } finally {
    g.open()
    data.close()
  }
})

/** An action's events as they come, and the id its run is named by: the first of them. */
const started = (lib: ReturnType<typeof story>["lib"], id: Parameters<typeof lib.submit>[0], action: unknown) => {
  const named = Promise.withResolvers<RunId>()
  const events = collect(
    lib.submit(id, action).pipe(Stream.tap((e) => Effect.sync(() => e.kind === "run" && named.resolve(e.runId)))),
  )
  return { runId: named.promise, events }
}

test("a stop or skip naming a run reaches that run alone: late after it ended, late while the next one runs", async () => {
  const gates: Partial<Record<Point, ReturnType<typeof gate>>> = {}
  const { lib, data, id, asked } = story(gates)
  try {
    const s = lib.session(id)
    const first = started(lib, id, { kind: "advance", input: { text: "第一句" } })
    const a = await first.runId
    const done = await first.events
    assert.deepEqual(done[0], { kind: "run", runId: a }, "the run is named first")
    const landed = s.log.nodes.get(s.log.head!)!
    const was = JSON.stringify([...s.log.nodes.values()])
    // late, after it ended: nothing at all
    assert.equal(lib.stop(id, a), null)
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: landed.id, stage: "record", runId: a }), {
      _tag: "tavern/RunOver",
    })
    assert.equal(JSON.stringify([...s.log.nodes.values()]), was)
    // late, while the next run is in its record: the next one is left to land whole
    const record = (gates.record = gate())
    const second = started(lib, id, { kind: "advance", input: { text: "第二句" } })
    const b = await second.runId
    await record.entered
    assert.notEqual(b, a)
    const at = asked()
    assert.equal(lib.stop(id, a), null)
    const turn = s.log.nodes.get(s.log.head!)!
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: turn.id, stage: "record", runId: a }), {
      _tag: "tavern/RunOver",
    })
    assert.notEqual(lib.turn(id).busy, null)
    record.open()
    const events = await second.events
    assert.ok(events.every((e) => e.kind !== "error"))
    const whole = s.log.nodes.get(turn.id)!
    assert.deepEqual(
      [whole.proseStatus, whole.stages?.record?.status],
      ["generated", "committed"],
      "record committed, never skipped",
    )
    assert.ok(asked() > at, "the next run asked on after the late stop")
    // the next run's own id, late too
    assert.equal(lib.stop(id, b), null)
    // a skip naming the run in flight is that run's
    const again = (gates.record = gate())
    const third = started(lib, id, { kind: "advance", input: { text: "第三句" } })
    const c = await third.runId
    await again.entered
    const its = s.log.head!
    const skipped = await collect(lib.submit(id, { kind: "skipStage", node: its, stage: "record", runId: c }))
    assert.deepEqual(
      skipped.slice(-2).map((e) => e.kind),
      ["change", "synced"],
    )
    again.open()
    await third.events
    assert.equal(s.log.nodes.get(its)!.stages?.record?.status, "skipped")
  } finally {
    for (const g of Object.values(gates)) g.open()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("the run's id on the wire: first on its stream, in an attach, and a stop or skip naming another is nothing", async () => {
  const lookup = gate()
  const narrate = { ...gate(), after: true }
  const gates: Partial<Record<Point, ReturnType<typeof gate> & { after?: boolean }>> = {}
  const { lib, data, id } = story(gates)
  try {
    await withServer(lib, async (base) => {
      const on = (init: RequestInit = {}) => ({ ...init, headers: { "x-tavern-story": String(id) } })
      const post = (action: unknown) => fetch(base, on({ method: "POST", body: JSON.stringify(action) }))
      const stop = async (runId?: string) =>
        (await (await fetch(`${base}/stop${runId ? `?runId=${runId}` : ""}`, on({ method: "POST" }))).json()) as {
          stopped: string | null
        }
      /** Reads a response until `re` has come, then hands back the reader and what came. */
      const until = async (res: Response, re: RegExp) => {
        const reader = res.body!.getReader()
        let got = ""
        while (!re.test(got)) got += new TextDecoder().decode((await reader.read()).value)
        return { reader, got }
      }
      const rest = async ({ reader, got }: { reader: ReadableStreamDefaultReader<Uint8Array>; got: string }) => {
        for (let r = await reader.read(); !r.done; r = await reader.read()) got += new TextDecoder().decode(r.value)
        return parseSse<{ runId?: string; node?: { proseStatus?: string } }>(got)
      }
      const named = (got: string) => parseSse<{ runId: string }>(got).find((f) => f.event === "run")!.data.runId

      // An ended run, for its id
      const ended = named(await (await post({ kind: "greet" })).text())

      // The gap: the action is sent, its run held at its lookup; its id is the stream's first frame, there before
      // anything else, and a stop that names it halts it, while a late one for the run before is nothing.
      gates.lookup = lookup
      const held = await until(await post({ kind: "advance", input: { text: "等等" } }), /event: run/)
      await lookup.entered
      const runId = named(held.got)
      assert.ok(held.got.startsWith("event: run\n"), held.got)
      assert.deepEqual(await stop(ended), { stopped: null })
      assert.equal(lib.turn(id).busy, "lookup")
      assert.deepEqual(await stop(runId), { stopped: "halted" })
      lookup.open()
      await rest(held)
      delete gates.lookup

      // Two clients on one story: one starts a run, the other attaches and learns the same id; its stop with that id
      // ends the run on both streams. The first client's late stop then leaves the second's next run alone, and its
      // late skip is answered 204, nothing to read.
      gates.narrate = narrate
      const mine = await until(await post({ kind: "advance", input: { text: "说下去" } }), /event: delta/)
      const run1 = named(mine.got)
      const attached = await until(await fetch(`${base}/turn`, on()), /event: attach/)
      const snap = parseSse<{ runId: string; phase: string }>(attached.got)[0]
      assert.deepEqual([snap.event, snap.data.runId, snap.data.phase], ["attach", run1, "narrate"])
      assert.deepEqual(await stop(run1), { stopped: "halted" })
      narrate.open()
      const [a, b] = await Promise.all([rest(mine), rest(attached)])
      assert.deepEqual(
        [
          a.findLast((e) => e.event === "change")?.data.node?.proseStatus,
          b.findLast((e) => e.event === "change")?.data.node?.proseStatus,
        ],
        ["stopped", "stopped"],
      )
      delete gates.narrate

      const record = (gates.record = gate())
      const theirs = await until(await post({ kind: "advance", input: { text: "再来" } }), /event: run/)
      await record.entered
      const head = lib.session(id).log.head!
      assert.deepEqual(await stop(run1), { stopped: null })
      const late = await post({ kind: "skipStage", node: head, stage: "record", runId: run1 })
      assert.equal(late.status, 204)
      assert.notEqual(lib.turn(id).busy, null)
      record.open()
      const next = await rest(theirs)
      assert.equal(next.findLast((e) => e.event === "change")?.data.node?.proseStatus, "generated")
      assert.equal(lib.session(id).log.nodes.get(head)!.stages?.record?.status, "committed")
      // unnamed, a stop is whatever runs now: nothing, idle
      assert.deepEqual(await stop(), { stopped: null })
    })
  } finally {
    lookup.open()
    narrate.open()
    for (const g of Object.values(gates)) g.open()
    data.close()
  }
})
