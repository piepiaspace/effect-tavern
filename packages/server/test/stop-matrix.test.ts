import { test } from "vite-plus/test"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { fake, type FakeCall } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { prose } from "@effect-tavern/runtime/src/journal.ts"
import { Effect, Fiber, Stream } from "effect"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { makeTurn } from "../src/turn.ts"
import { collect } from "./helpers.ts"
// The player's Stop at every point of a run, and a skip of one stage
// while another runs beside it. Each point is held by a gate on the model's call (no timers): the run is stopped there,
// then the gate opens. Before any prose and any node the action is withdrawn and nothing is written; anywhere after,
// it is halted: what was cut leaves no outcome, its call is filed under the node as cancelled, and no model is asked
// anything after the stop.

const card: Card = {
  ...full,
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)),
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
  passages: [{ when: { all: [] }, note: "次日。", boundary: true }],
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
  sdk.doGenerate = async (o) => {
    asked++
    const pt = pointOf(o, settled)
    if (pt === "record") settled = true
    log.push(pt)
    const g = gates[pt]
    if (g) {
      g.enter()
      await g.wait
    }
    return generate(o)
  }
  sdk.doStream = async (o) => {
    asked++
    const pt = pointOf(o, settled)
    log.push(pt)
    const g = gates[pt]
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

const points: readonly { at: Point; after?: boolean; withdrawn: boolean }[] = [
  { at: "lookup", withdrawn: true },
  { at: "narrate", withdrawn: true },
  { at: "narrate", after: true, withdrawn: false },
  { at: "polish", withdrawn: false },
  { at: "record", withdrawn: false },
  { at: "theater", withdrawn: false },
  { at: "passage", withdrawn: false },
]

test("a Stop at every point of a run: withdrawn before any word or node, halted after, and nothing asked after it", async () => {
  for (const { at, after, withdrawn } of points) {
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
        lib.submit(id, { kind: "act", input: { text: "我拔剑。" } }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "stage" && e.phase === "narrate") armed = true
              if (e.kind === "delta" && armed) heard.resolve()
            }),
          ),
        ),
      )
      await g.entered
      if (after) await heard.promise
      const before = new Set(s.log.nodes.keys())
      const at0 = asked()
      assert.equal(lib.stop(id), withdrawn ? "withdrawn" : "halted", label)
      const events = await run
      g.open()
      assert.equal(asked(), at0, `${label}: no model asked after the stop ${log.join()}`)
      assert.ok(
        events.every((e) => e.kind !== "error"),
        label,
      )
      assert.equal(lib.turn(id).busy, null, label)
      if (withdrawn) {
        assert.deepEqual([s.log.nodes.size, s.log.head], [before.size, root], label)
        continue
      }
      const versions = [...s.log.nodes.values()].filter((t) => t.parent === root)
      const turn = versions.at(-1)!
      // nothing the stop cut or kept from starting wrote an outcome (record and theater run side by side, so a stop in
      // one cuts the other; a passage starts only after both), and no passage child landed
      const settling = at === "record" || at === "theater"
      if (at !== "passage") {
        assert.equal(turn.stages?.passage, undefined, label)
        if (!settling) assert.deepEqual([turn.stages?.record, turn.stages?.theater], [undefined, undefined], label)
      }
      assert.ok(![...s.log.nodes.values()].some((t) => t.passage), label)
      const filed = Object.values(lib.calls(id).list()).flat()
      switch (at) {
        case "narrate":
          assert.deepEqual([versions.length, turn.end, FIRST.startsWith(prose(turn))], [1, "stopped", true], label)
          break
        case "lookup":
        case "polish":
        case "record":
        case "theater":
        case "passage":
          assert.equal(turn.stages?.[at], undefined, label)
      }
      // the call the stop cut is filed with the node, said cancelled (a halted narration lands what it wrote)
      const phase = ["record", "theater"].includes(at) ? "record" : at === "passage" ? "lookup" : at
      if (!after)
        assert.ok(
          filed.some((c) => c.phase === phase && (c.out as { status?: string } | undefined)?.status === "cancelled"),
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
    await collect(lib.submit(id, { kind: "act", input: { text: "我拔剑。" } }))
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
    const run = collect(lib.submit(id, { kind: "act", input: { text: "我拔剑。" } }))
    await Promise.all([record.entered, theater.entered])
    const turn = [...s.log.nodes.values()].filter((t) => t.parent === root).at(-1)!
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: [...s.log.nodes.keys()][0], stage: "record" }), {
      _tag: "tavern/Busy",
    })
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: turn.id, stage: "polish" }), { _tag: "tavern/Busy" })
    const skipped = await collect(lib.submit(id, { kind: "skipStage", node: turn.id, stage: "record" }))
    assert.equal(skipped.at(-1)?.kind, "change")
    assert.equal(s.log.nodes.get(turn.id)!.stages?.record?.status, "skipped")
    theater.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    const done = s.log.nodes.get(turn.id)!
    assert.deepEqual([done.stages?.record?.status, done.theaters.options], ["skipped", canned.options])
    assert.deepEqual(done.stages?.theater, { status: "committed" })
    // a record skipped opens no passage
    assert.ok(![...s.log.nodes.values()].some((t) => t.passage))
    assert.ok(
      Object.values(lib.calls(id).list())
        .flat()
        .some((c) => c.phase === "record"),
    )
  } finally {
    record.open()
    theater.open()
    data.close()
  }
})

test("stop immediately after first prose chunk returns halted even before track() drains delta", async () => {
  // Hold the first `delta` event inside `observe` (between emitting() and turn.ts's track()),
  // proving that `r.halts` is still false while `signal.hasProse()` synchronously forces "halted".
  const deltaHeld = gate()
  const streamGate = { ...gate(), after: true }
  const { lib, data, id } = story({ narrate: streamGate })
  try {
    const s = lib.session(id)
    const root = s.log.head
    let heldFirstDelta = false
    const turn = makeTurn(s, (_a, events) =>
      events.pipe(
        Stream.tap((e) => {
          if (e.kind === "delta" && e.part.type === "text-delta" && !heldFirstDelta) {
            heldFirstDelta = true
            deltaHeld.enter()
            return Effect.promise(() => deltaHeld.wait)
          }
          return Effect.void
        }),
      ),
    )
    const run = collect(turn.start({ kind: "act", input: { text: "我拔剑。" } }))
    await deltaHeld.entered
    // `track()` has NOT seen the delta yet (blocked in `observe`), yet `stop()` must return "halted"
    assert.equal(turn.stop(), "halted")
    deltaHeld.open()
    streamGate.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    const versions = [...s.log.nodes.values()].filter((t) => t.parent === root)
    assert.equal(versions.length, 1)
    assert.equal(versions[0].end, "stopped")
    assert.ok(prose(versions[0]).length > 0)
  } finally {
    deltaHeld.open()
    streamGate.open()
    data.close()
  }
})

test("withdrawn signals stopped immediately so a re-entrant start has no cross-run interference", async () => {
  const g = gate()
  const { lib, data, id } = story({ lookup: g })
  try {
    const s = lib.session(id)
    const root = s.log.head
    const first = collect(lib.submit(id, { kind: "act", input: { text: "第一句" } }))
    await g.entered
    assert.equal(lib.stop(id), "withdrawn")
    // Release the old lookup gate and immediately start a new turn
    g.open()
    const second = collect(lib.submit(id, { kind: "act", input: { text: "第二句" } }))
    const [e1, e2] = await Promise.all([first, second])
    assert.ok(e1.every((e) => e.kind !== "error"))
    assert.ok(e2.every((e) => e.kind !== "error"))
    const children = [...s.log.nodes.values()].filter((t) => t.parent === root)
    assert.equal(children.length, 1)
    assert.equal(children[0].input.text, "第二句")
  } finally {
    g.open()
    data.close()
  }
})

test("unheard failure after subscriber disconnects is retained for the next attach()", async () => {
  const g = gate()
  const { lib, data, id } = story({ narrate: g }, { fail: "narrate" })
  try {
    const stream = lib.submit(id, { kind: "act", input: { text: "测试断开" } })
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
