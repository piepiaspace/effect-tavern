import { test } from "vite-plus/test"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { fake, type FakeCall } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { prose } from "@effect-tavern/runtime/src/journal.ts"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { library, type PublicEvent } from "../src/library.ts"
// The player's Stop at every point of a run (docs/turn-pipeline-sdd-brief.md §2.4, §五 2), and a skip of one stage
// while another runs beside it. Each point is held by a gate on the model's call (no timers): the run is stopped there,
// then the gate opens. Before any prose and any node the action is withdrawn and nothing is written; anywhere after,
// it is halted: what was cut leaves no outcome, its call is filed under the node as cancelled, and no model is asked
// anything after the stop.

const card: Card = {
  ...full,
  director: true,
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)),
  lexicon: [{ id: "phrase", pattern: "不是*而是", hint: "八股" }],
  products: [
    ...full.products!,
    { id: ProductId.make("notes"), role: "chronicle", text: "Notes.", shape: { kind: "text" }, feed: true, on: true },
    { id: ProductId.make("options"), role: "theater", text: "Options.", shape: { kind: "list", max: 4 }, on: true },
  ],
  passages: [{ when: { all: [] }, text: "次日。", digest: ["notes"] }],
}
const FIRST = "第一稿：不是这样而是那样。".repeat(24)
const SECOND = "第二稿：不是此处而是彼处。".repeat(24)
const canned = { notes: "N", options: ["A", "B"], people: [], scene: { place: "P", present: [] } }

/** Where a call is in the run: its phase, which narration (the first draft, the rewrite), which record-phase call. */
type Point =
  | "lookup"
  | "direct"
  | "decide"
  | "narrate"
  | "check"
  | "rewrite"
  | "polish"
  | "record"
  | "theater"
  | "passage"
const pointOf = (o: FakeCall, narrations: number): Point => {
  const d = readStage(o)
  if (d.phase === "narrate") return narrations > 1 ? "rewrite" : "narrate"
  if (d.phase !== "record") return d.phase
  if (d.subject.includes("preceding story transcript")) return "passage"
  return d.tools.includes("finish_record") ? "record" : "theater"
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
  let narrations = 0
  let asked = 0
  const log: Point[] = []
  const model = fake((o) => {
    const d = readStage(o)
    if (pointOf(o, narrations) === scene.fail) throw new Error("scripted failure")
    if (d.phase === "narrate") return { text: narrations === 1 ? FIRST : SECOND }
    if (d.phase === "check")
      return { text: JSON.stringify({ fired: [], violated: narrations === 1 ? [card.guard[0]] : [] }) }
    return defaultAnswer(d, canned)
  })
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const generate = sdk.doGenerate.bind(sdk)
  const stream = sdk.doStream.bind(sdk)
  sdk.doGenerate = async (o) => {
    asked++
    log.push(pointOf(o, narrations))
    const g = gates[pointOf(o, narrations)]
    if (g) {
      g.enter()
      await g.wait
    }
    return generate(o)
  }
  sdk.doStream = async (o) => {
    asked++
    narrations++
    log.push(pointOf(o, narrations))
    const g = gates[pointOf(o, narrations)]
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

const collect = (s: Stream.Stream<PublicEvent>) => Effect.runPromise(Stream.runCollect(s)).then((es) => [...es])

const points: readonly { at: Point; after?: boolean; withdrawn: boolean }[] = [
  { at: "lookup", withdrawn: true },
  { at: "decide", withdrawn: true },
  { at: "direct", withdrawn: true },
  { at: "narrate", withdrawn: true },
  { at: "narrate", after: true, withdrawn: false },
  { at: "check", withdrawn: false },
  { at: "rewrite", withdrawn: false },
  { at: "rewrite", after: true, withdrawn: false },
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
              // the rewrite's own words: those after the narrate stage that names the version it replaces
              if (e.kind === "stage" && e.phase === "narrate")
                armed = at !== "rewrite" || e.draft?.replace !== undefined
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
        case "rewrite":
          if (after) {
            assert.deepEqual([versions.length, turn.sibling, turn.end], [2, "rewrite", "stopped"], label)
            assert.ok(SECOND.startsWith(prose(turn)), label)
            // the first draft's verdict is its own: a rewrite cut before its check claims none
            assert.deepEqual(
              [versions[0].stages?.check, turn.stages?.check],
              [{ status: "committed" }, undefined],
              label,
            )
          } else assert.deepEqual([versions.length, prose(turn)], [1, FIRST], label)
          break
        case "check":
          assert.deepEqual([versions.length, turn.stages?.check, turn.violated], [1, undefined, []], label)
          break
        default:
          assert.equal(at === "decide" ? undefined : turn.stages?.[at], undefined, label)
      }
      // the call the stop cut is filed with the node, said cancelled (a halted narration lands what it wrote)
      const phase = at === "rewrite" ? "narrate" : ["record", "theater", "passage"].includes(at) ? "record" : at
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
    assert.ok(filed.some((c) => c.phase === "record" && (c.out as { status?: string }).status === "cancelled"))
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
    const root = s.log.head
    const run = collect(lib.submit(id, { kind: "act", input: { text: "我拔剑。" } }))
    await Promise.all([record.entered, theater.entered])
    const turn = [...s.log.nodes.values()].filter((t) => t.parent === root).at(-1)!
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: [...s.log.nodes.keys()][0], stage: "record" }), {
      _tag: "tavern/Busy",
    })
    assert.throws(() => lib.submit(id, { kind: "skipStage", node: turn.id, stage: "check" }), { _tag: "tavern/Busy" })
    const skipped = await collect(lib.submit(id, { kind: "skipStage", node: turn.id, stage: "record" }))
    assert.equal(skipped.at(-1)?.kind, "change")
    assert.equal(s.log.nodes.get(turn.id)!.stages?.record?.status, "skipped")
    theater.open()
    const events = await run
    assert.ok(events.every((e) => e.kind !== "error"))
    const done = s.log.nodes.get(turn.id)!
    assert.deepEqual([done.stages?.record?.status, done.products.options], ["skipped", canned.options])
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
