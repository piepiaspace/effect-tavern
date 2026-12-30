// What a theater reads and when it runs (`inputPhase`): `scene` beside the record on the prose alone, `postState` once
// the record is through, on the state it left.
import { it, test } from "@effect/vitest"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { Deferred, Effect, Fiber, type Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { offstageCompiler } from "../src/capabilities/compile-prompt.ts"
import { theaterCall } from "../src/capabilities/theater.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { ProductId, type NodeId } from "../src/ids.ts"
import { decodeStoredLayer, resolve } from "../src/layer.ts"
import { packTheaterProblem } from "../src/pack-theater.ts"
import { lint } from "../src/lint.ts"
import { checkPackValue } from "../src/pack-check.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { theaterAsk, validateTheater, type Theater } from "../src/theater.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const MOVES = {
  id: "moves",
  surface: "composer",
  text: "Next moves.",
  schema: { type: "array", items: { type: "string" } },
}
const INNER = { id: "inner", text: "An unspoken thought." }
const TRACK = {
  id: "track",
  text: "The track, at tide {{state.tide}}.",
  inputPhase: "postState",
  when: { path: "tide", op: "gte", value: 1 },
  schema: { type: "array", maxItems: 1, items: { type: "string", "x-catalog": "tracks" } },
}
const CANNED = { moves: ["wait", "leave"], inner: "Not yet.", track: ["storm"] }
const pipeline = { lookup: false, narrate: true, polish: false, record: true, offstage: false, theater: true }

type Settles = { readonly state?: object; readonly fail?: true; readonly hold?: Effect.Effect<void> }
const play = (theaters: readonly object[], record: Settles = { state: { tide: 2 } }, switches: object = {}) => {
  const decoded = decodeCard({
    ...chat,
    state: {
      schema: {
        type: "object",
        properties: { tide: { type: "integer" }, wreck: { type: "string", "x-hidden": true } },
        required: ["tide", "wreck"],
      },
      initial: { tide: 1, wreck: "the hidden wreck" },
    },
    catalogs: [{ id: "tracks", items: [{ id: "calm" }, { id: "storm", when: { path: "tide", op: "gte", value: 2 } }] }],
    theaters: theaters.map((t) => ("agentRef" in t ? { ...t, agentRef: "builtin:worldkeeper" } : t)),
    pipeline: { ...pipeline, ...switches },
  })
  // the roles a card names are checked as it is read, and those here may be fewer by the time it is played
  const card: Card = { ...decoded, theaters: theaters as readonly Theater[] }
  const asked: string[] = []
  const calls = new Map<string, FakeCall>()
  const events: Event[] = []
  const recording = Deferred.makeUnsafe<void>()
  const model = fake(async (o): Promise<FakeReply> => {
    const stage = readStage(o)
    if (stage.phase !== "record") return defaultAnswer(stage)
    const id = stage.asked.find((a) => a in CANNED)
    if (id) {
      asked.push(id)
      calls.set(id, o)
      return defaultAnswer(stage, CANNED)
    }
    asked.push("record")
    await Effect.runPromise(Deferred.succeed(recording, undefined))
    if (record.hold) await Effect.runPromise(record.hold)
    if (record.fail) throw new Error("the record is away")
    return defaultAnswer(stage, { state: record.state ?? {} })
  })
  const session = makeSession({
    card,
    rows: () => ({}),
    model: () => model,
    execution: () => ({ record: "direct" as const }),
  })
  const { signal, send } = makeSignal()
  const perform = (command: Parameters<typeof session.perform>[0]) =>
    outcome(session.perform(command, signal).pipe(Stream.tap((e) => Effect.sync(() => void events.push(e)))))
  /** The products a node held in each change written so far. */
  const written = () =>
    events.flatMap((e) => (e.kind === "change" && e.node ? [Object.keys(e.node.turn.theaters)] : []))
  const saw = (id: string) => calls.get(id)!.prompt.map(fakeText).join("\n")
  const until = (done: () => boolean) =>
    Effect.promise(async () => {
      while (!done()) await new Promise((next) => setTimeout(next, 1))
    })
  return { card, session, perform, send, asked, calls, events, recording, written, saw, until }
}
const on = { kind: "advance", input: { text: "On." } } as const
const again = (node: NodeId, product?: string) =>
  ({ kind: "runStage", node, stage: "theater", ...(product && { product: ProductId.make(product) }) }) as const

it.effect(
  "scene theaters answer and are kept while the record is still out; postState ones wait for what it wrote",
  () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const p = play([MOVES, INNER, TRACK], { state: { tide: 2 }, hold: Deferred.await(gate) })
      const running = yield* Effect.forkChild(p.perform(on))
      yield* Deferred.await(p.recording)
      yield* p.until(() => p.written().some((held) => held.includes("moves") && held.includes("inner")))
      assert.ok(!p.asked.includes("track"))
      for (const id of ["moves", "inner"]) assert.doesNotMatch(p.saw(id), /<state>|tide|wreck/)

      yield* Deferred.succeed(gate, undefined)
      const turn = yield* Fiber.join(running)
      assert.deepEqual(turn.theaters, CANNED)
      assert.deepEqual([turn.stages?.record?.status, turn.stages?.theater?.status], ["committed", "committed"])
      assert.equal(p.asked.at(-1), "track")
      const track = p.saw("track")
      assert.match(track, /at tide 2/)
      assert.match(track, /<state>\s*\{"tide":2\}/)
      assert.doesNotMatch(track, /wreck/)
      assert.match(JSON.stringify(p.calls.get("track")!.responseFormat), /"storm"/)
    }),
)

it.effect("a postState theater runs on the state as it stands when the record is off, skipped or failed (#346)", () =>
  Effect.gen(function* () {
    const stands = (p: ReturnType<typeof play>) => {
      assert.match(p.saw("inner"), /<state>\s*\{"tide":1\}/)
    }
    const off = play([{ ...INNER, inputPhase: "postState" }], {}, { record: false })
    assert.deepEqual((yield* off.perform(on)).theaters, { inner: CANNED.inner })
    assert.ok(!off.asked.includes("record"))
    stands(off)

    const failed = play([{ ...INNER, inputPhase: "postState" }], { fail: true })
    const cut = yield* failed.perform(on)
    assert.deepEqual([cut.stages?.record?.status, cut.stages?.theater?.status], ["failed", "committed"])
    stands(failed)

    const skipped = play([{ ...INNER, inputPhase: "postState" }], { hold: Effect.never })
    const running = yield* Effect.forkChild(skipped.perform(on))
    yield* Deferred.await(skipped.recording)
    assert.ok(skipped.send({ kind: "skip", node: skipped.session.log.head!, stage: "record" }))
    const turn = yield* Fiber.join(running)
    assert.deepEqual([turn.stages?.record?.status, turn.stages?.theater?.status], ["skipped", "committed"])
    stands(skipped)
  }),
)

it.effect("a Stop or a skip while the record is out leaves the postState theaters unasked", () =>
  Effect.gen(function* () {
    const held = (a: "stop" | "skip") =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const p = play([INNER, TRACK], { state: { tide: 2 }, hold: Deferred.await(gate) })
        const running = yield* Effect.forkChild(p.perform(on))
        yield* Deferred.await(p.recording)
        yield* p.until(() => p.written().some((ids) => ids.includes("inner")))
        const node = p.session.log.head!
        assert.ok(p.send(a === "stop" ? { kind: "stop" } : { kind: "skip", node, stage: "theater" }))
        yield* Deferred.succeed(gate, undefined)
        yield* Effect.exit(Fiber.join(running))
        assert.ok(!p.asked.includes("track"))
        return p.session.log.nodes.get(node)!
      })
    const stopped = yield* held("stop")
    assert.deepEqual([stopped.theaters, stopped.record], [{ inner: CANNED.inner }, undefined])
    const skipped = yield* held("skip")
    assert.deepEqual(skipped.theaters, { inner: CANNED.inner })
    assert.deepEqual([skipped.stages?.record?.status, skipped.stages?.theater?.status], ["committed", "skipped"])
  }),
)

it.effect("both tracks conclude in one outcome: what failed on either is named, and a rerun asks only that", () =>
  Effect.gen(function* () {
    const p = play([INNER, { ...TRACK, schema: { type: "array", items: { type: "integer" } } }])
    const turn = yield* p.perform(on)
    assert.deepEqual(turn.theaters, { inner: CANNED.inner })
    assert.deepEqual([turn.stages?.theater?.status, turn.stages?.theater?.failedProducts], ["failed", ["track"]])
    p.asked.length = 0
    yield* Effect.exit(p.perform(again(turn.id)))
    assert.deepEqual([...new Set(p.asked)], ["track"])
  }),
)

it.effect("asked again on a settled node, each theater reads what its own run read, as the preview compiles it", () =>
  Effect.gen(function* () {
    const p = play([MOVES, INNER, TRACK])
    const turn = yield* p.perform(on)
    const first = new Map(p.calls)
    const { state } = p.session.context(turn.id)
    yield* Effect.forEach(
      p.card.theaters!,
      (theater) =>
        Effect.gen(function* () {
          yield* p.perform(again(turn.id, theater.id))
          const call = p.calls.get(theater.id)!
          assert.notEqual(call, first.get(theater.id))
          assert.deepEqual(call.prompt, first.get(theater.id)!.prompt)
          // handed the state either way: only the theater's own phase decides whether the document carries it
          const compiled = yield* offstageCompiler.run({
            stage: "theater",
            input: {
              theater,
              mode: "demand",
              scene: { kind: "prose", prose: "hello world" },
              context: { state: state as Schema.Json },
              visibleState: { tide: 2 },
              catalogs: p.card.catalogs,
            },
          })
          const states = compiled.messages.some((m) => JSON.stringify(m.content).includes("<state>"))
          assert.deepEqual([theater.id, states], [theater.id, p.saw(theater.id).includes("<state>")])
        }),
      { discard: true },
    )
  }),
)

test("a card theater that reads the state must be postState; a pack theater never is", () => {
  const base = { id: ProductId.make("aside"), text: "An aside." }
  const picks = { type: "string", "x-catalog": "tracks" }
  const reading: readonly (readonly [Partial<Theater>, RegExp])[] = [
    [{ when: { all: [] } }, /this theater has when: set inputPhase: "postState"/],
    [{ schema: { type: "array", items: { type: "object", properties: { id: picks } } } }, /has x-catalog/],
    ...["{{state.tide}}", "{{ /tide }}", "{{derived.phase}}", "{{lore.door.floor}}", "{{meta.day}}"].map(
      (hole) => [{ text: `At ${hole}.` }, /has a state placeholder in text/] as const,
    ),
  ]
  for (const [part, why] of reading) {
    assert.throws(() => validateTheater({ ...base, ...part }), why)
    assert.throws(() => validateTheater({ ...base, ...part, inputPhase: "scene" }), why)
    assert.doesNotThrow(() => validateTheater({ ...base, ...part, inputPhase: "postState" }))
  }
  for (const text of ["{{user}} waits.", "{{place}}"]) assert.doesNotThrow(() => validateTheater({ ...base, text }))

  assert.equal(packTheaterProblem(base), undefined)
  assert.equal(packTheaterProblem({ ...base, inputPhase: "scene" }), undefined)
  assert.match(packTheaterProblem({ ...base, inputPhase: "postState" }) ?? "", /no card state to wait for/)
  const pack = { id: "p", name: "P", theaters: [{ ...base, inputPhase: "postState" }] }
  const problems = checkPackValue(pack).diagnostics.filter((d) => d.level === "error")
  assert.deepEqual([...new Set(problems.map((d) => d.rule))], ["theater"])
  assert.throws(() => decodeStoredLayer(pack), /no card state to wait for/)

  // a pack goes under any card: it reads the state by no road, and names no role a card may lack
  for (const [part] of reading)
    for (const inputPhase of ["scene", "postState"] as const)
      assert.match(packTheaterProblem({ ...base, ...part, inputPhase }) ?? "", /have no card state to read/)
  for (const agentRef of ["builtin:worldkeeper", "builtin:sweep"])
    assert.equal(packTheaterProblem({ ...base, agentRef }), undefined)
  for (const agentRef of ["guide", "card:ferry/guide", "builtin:narrator", "companion:illustrator", "builtin:nobody"])
    assert.match(packTheaterProblem({ ...base, agentRef }) ?? "", /no product work on agent/)
  const tide = { id: "p", name: "P", theaters: [{ ...base, text: "At {{state.tide}}." }] }
  assert.ok(checkPackValue(tide).diagnostics.some((d) => d.level === "error" && d.rule === "theater"))
  assert.throws(() => decodeStoredLayer(tide), /have no card state to read/)
})

test("no road fills a placeholder in a theater that is written before the state is: called alone, it is refused", () => {
  const aside: Theater = { id: ProductId.make("aside"), text: "At {{state.tide}}." }
  const context = { state: { tide: 7 } }
  assert.equal(theaterAsk(aside, context), aside.text)
  assert.equal(theaterAsk({ ...aside, inputPhase: "postState" }, context), "At 7.")
  const input = { scene: { kind: "prose", prose: "Fog." }, mode: "demand", context } as const
  assert.throws(() => theaterCall({ ...input, theater: aside }), /Theater aside: .*set inputPhase: "postState"/)
  assert.doesNotThrow(() => theaterCall({ ...input, theater: { ...aside, inputPhase: "postState" } }))
})

it.effect("a theater whose role is not there fails alone, and not at all while it is off", () =>
  Effect.gen(function* () {
    const lost = { ...INNER, id: "lost", agentRef: "builtin:nobody" }
    const off = play([MOVES, { ...lost, on: false }])
    const quiet = yield* off.perform(on)
    assert.deepEqual([quiet.theaters, quiet.stages?.theater?.status], [{ moves: CANNED.moves }, "committed"])

    const p = play([MOVES, lost])
    const turn = yield* p.perform(on)
    assert.equal(turn.proseStatus, "generated")
    assert.deepEqual(turn.theaters, { moves: CANNED.moves })
    assert.deepEqual([turn.stages?.theater?.status, turn.stages?.theater?.failedProducts], ["failed", ["lost"]])
    assert.match(JSON.stringify(turn.stages?.theater), /builtin:nobody/)
  }),
)

it.effect("each call says which phase it was asked in, its turn's own and one asked again alike", () =>
  Effect.gen(function* () {
    const p = play([MOVES, TRACK])
    const turn = yield* p.perform(on)
    yield* p.perform(again(turn.id, "track"))
    const phases = p.events.flatMap((e) => (e.kind === "call" ? (e.asks ?? []).map((a) => [a.id, a.inputPhase]) : []))
    assert.deepEqual(phases, [
      ["moves", "scene"],
      ["track", "postState"],
      ["track", "postState"],
    ])
  }),
)

test("the place above the input box is one slot: a card's composer theater has it whole, and the first on holds it", () => {
  const composer = (id: string, more: Partial<Theater> = {}): Theater => ({
    id: ProductId.make(id),
    surface: "composer",
    text: id,
    ...more,
  })
  const inner: Theater = { id: ProductId.make("inner"), text: "inner" }
  const rows = {
    pack: decodeStoredLayer({ id: "p", name: "P", theaters: [composer("options"), composer("extra"), inner] }),
  }
  const held = (theaters: readonly Theater[], more: Partial<Card> = {}) =>
    resolve({ ...chat, theaters, ...more }, rows).theaters.map((t) => t.id)
  assert.deepEqual(held([]), ["options", "inner"])
  assert.deepEqual(held([composer("moves")]), ["moves", "inner"])
  assert.deepEqual(held([composer("options"), composer("moves")]), ["options", "inner"])
  // one that is off suppresses the pack's and stays listed, to be switched on
  assert.deepEqual(held([composer("moves", { on: false })]), ["moves", "inner"])
  assert.deepEqual(held([composer("moves", { on: false }), composer("dares")]), ["moves", "dares", "inner"])
  // one a view draws is that view's, and leaves the slot to the next
  const views = [{ id: ProductId.make("deck"), consumes: [ProductId.make("moves")], html: "<p></p>" }]
  assert.deepEqual(held([composer("moves"), composer("dares")], { views }), ["moves", "dares", "inner"])

  const slot = (theaters: readonly Theater[], more: Partial<Card> = {}) =>
    resolve({ ...chat, theaters, ...more }, rows).composerSlot
  assert.equal(slot([]), "options")
  assert.equal(slot([composer("moves"), composer("dares")]), "moves")
  assert.equal(slot([composer("moves", { on: false })]), undefined, "off, and the pack's gives way to it")
  assert.equal(slot([composer("moves"), composer("dares")], { views }), "dares")
  assert.equal(slot([composer("moves")], { views }), undefined)

  const slots = (theaters: readonly Theater[], more: Partial<Card> = {}) =>
    lint({ ...chat, theaters, ...more }).flatMap((d) => (d.rule === "composer-slot" ? [`${d.level} ${d.path}`] : []))
  assert.deepEqual(slots([composer("moves"), composer("dares")]), ["warn theaters.dares"])
  assert.deepEqual(slots([composer("moves"), composer("dares", { on: false })]), [])
  assert.deepEqual(slots([composer("moves"), composer("dares")], { views }), [])
})
