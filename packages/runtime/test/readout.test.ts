// #314 slice B: readouts in three forms (choice / boolean / score), settled by one decision call when the turn writes no
// product (`readoutPass`), by record's tool loop otherwise, to the same answers and the same folded state; and decide's
// native pre-check in front of the decide LLM. The decision model is scripted (provider `fakeDecision`).
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, fakeDecision, type BoundDecision, type ScriptedAnswers } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { makeCard, type Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, productsOff } from "./cards/index.ts"

const fields: Card["rules"]["fields"] = [
  ...chat.rules.fields,
  { path: "trust", type: "int", min: 0, max: 10, initial: 5 },
  { path: "open", type: "boolean", initial: false },
  { path: "mood", type: "int", min: -2, max: 2, initial: 0 },
]
const card: Card = {
  ...chat,
  // a world product no record asks (its `when` never holds): only the readout writes it
  products: [
    {
      id: ProductId.make("scene"),
      role: "world",
      text: "Scene",
      on: true,
      when: { any: [] },
      shape: { kind: "record", keys: [{ key: "place", type: "text" }] },
      initial: { place: "inn" },
    },
  ],
  rules: {
    fields,
    actions: [],
    readouts: [
      {
        id: "warmth",
        text: "Did they grow closer?",
        options: [
          {
            id: "close",
            text: "closer",
            do: [
              { path: "trust", add: 1 },
              { world: "scene", patch: { place: "garden" } },
            ],
          },
          { id: "none", text: "no change", do: [] },
        ],
      },
      { kind: "boolean", id: "door", text: "Was the door opened?", yes: [{ path: "open", set: true }] },
      {
        kind: "score",
        id: "tone",
        text: "How warm was the tone?",
        levels: ["cold", "cool", "even", "warm", "hot"],
        into: { path: "mood", mode: "set", offset: -2 },
      },
    ],
  },
}
const ANSWERS = { warmth: "close", door: "true", tone: "3" }
const choice = (c: string, p?: number) => ({
  type: "choice" as const,
  choice: c,
  ...(p !== undefined && { probabilities: { [c]: p } }),
})
const yes = (probability: number) => ({ type: "boolean" as const, probability })
const score = (s: number) => ({ type: "score" as const, score: s })

/** One turn on `c`: its node, its state, the calls but narrate's by `phase[:via]`; record's tool loop answers
 *  `ANSWERS`. */
const turn = (c: Card, decision?: BoundDecision, decide: unknown = { next: "end" }) =>
  Effect.gen(function* () {
    const model = fake((o) => {
      const doc = readStage(o)
      return doc.phase === "decide" ? { text: JSON.stringify(decide) } : defaultAnswer(doc, { answers: ANSWERS })
    })
    const S = makeSession({ card: c, rows: () => productsOff, model: () => model, decision: () => decision })
    const g = S.greet({ text: "G" }).node!
    const events: Event[] = []
    const t = yield* outcome(
      S.act(g.turn.id, { text: "open the door" }).pipe(Stream.tap((e) => Effect.sync(() => void events.push(e)))),
    )
    const calls = events.flatMap((e) => (e.kind === "call" ? [e] : []))
    const ctx = S.context(t.id)
    return {
      t,
      calls,
      phases: calls.flatMap((x) => (x.phase === "narrate" ? [] : [x.via ? `${x.phase}:${x.via}` : x.phase])),
      state: { trust: ctx.fields.trust, open: ctx.fields.open, mood: ctx.fields.mood, scene: ctx.world.scene },
      gardens: S.node(t.id).worldChanges.filter((w) => w.kind === "patch_record").length,
    }
  })
const scripted = (answers: ScriptedAnswers, mode: "native" | "llm" = "native") => {
  let asked = 0
  const D = fakeDecision(() => {
    asked++
    return answers
  }, mode)
  return { D, asked: () => asked }
}

it.effect("readouts: the fast path and record's tool loop answer alike and fold to the same state", () =>
  Effect.gen(function* () {
    const loop = yield* turn(card)
    assert.deepEqual(loop.phases, ["record"])
    assert.deepEqual(loop.t.answers, ANSWERS)
    assert.deepEqual(loop.state, { trust: 6, open: true, mood: 1, scene: { place: "garden" } })
    const native = yield* turn(card, scripted({ r0: choice("close", 0.9), r1: yes(0.9), r2: score(3.2) }).D)
    const llm = yield* turn(card, scripted({ r0: choice("close"), r1: yes(0.95), r2: score(2.6) }, "llm").D)
    for (const fast of [native, llm]) {
      assert.deepEqual(fast.phases, ["record:decision"]) // no tool loop
      assert.deepEqual(fast.t.answers, loop.t.answers)
      assert.deepEqual(fast.state, loop.state)
      // the readout's world write lives in the answers, settled on every fold: never in the node's changes
      assert.deepEqual(fast.t.changes, [])
      assert.equal(fast.gardens, 1)
    }
    assert.deepEqual((native.calls.find((x) => x.via)!.out as { lines: unknown[] }).lines, [
      { label: "Did they grow closer?", p: 0.9, band: [0.75, 0.75], choice: "close" },
      { label: "Was the door opened?", p: 0.9 },
      { label: "How warm was the tone?", p: null, score: { value: 3.2, scale: 4 } },
    ])
  }),
)

it.effect("readouts: an unclear answer, a failed call or a product to write goes to record's tool loop", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      [
        { r0: choice("close", 0.6), r1: yes(0.9), r2: score(3) }, // a native choice under HI
        { r0: choice("close", 0.9), r1: yes(0.5), r2: score(3) }, // a boolean between LO and HI
      ],
      (answers) =>
        turn(card, scripted(answers).D).pipe(
          Effect.map((r) => {
            assert.deepEqual(r.phases, ["record:decision", "record"])
            assert.equal((r.calls.find((x) => x.via)!.out as { verdict: string }).verdict, "escalate")
            assert.deepEqual(r.t.answers, ANSWERS)
          }),
        ),
    )
    const boom = fakeDecision(() => {
      throw new Error("upstream down")
    })
    const failed = yield* turn(card, boom)
    assert.deepEqual(failed.phases, ["record:decision", "record"])
    // a product to write: the tool loop answers the readouts with it, no decision call
    const writing = { ...card, products: card.products!.map(({ when: _when, ...p }) => p) }
    const s = scripted({ r0: choice("close", 0.9), r1: yes(0.9), r2: score(3) })
    const wrote = yield* turn(writing, s.D)
    assert.deepEqual(wrote.phases, ["record"])
    assert.equal(s.asked(), 0)
  }),
)

it.effect("decide: a native pre-check settles a clear beat in one call; anything unclear goes to the decide LLM", () =>
  Effect.gen(function* () {
    const fighting: Card = {
      ...chat,
      rules: {
        fields,
        actions: [
          { id: "rest", text: "Rest", do: [{ path: "trust", add: 1 }] },
          { id: "strike", text: "Strike", roll: { judge: "a tired guard" }, hit: [{ path: "mood", set: 2 }], miss: [] },
        ],
      },
    }
    const clear = yield* turn(fighting, scripted({ next: choice("strike", 0.9), intent: yes(0.9), c1: score(3) }).D)
    const decided = (r: { phases: string[] }) => r.phases.filter((p) => p.startsWith("decide"))
    assert.deepEqual(decided(clear), ["decide:decision"])
    assert.equal(clear.t.beats.length, 1)
    assert.deepEqual([clear.t.beats[0].next, clear.t.beats[0].chance], ["strike", 0.75])
    const ended = yield* turn(fighting, scripted({ next: choice("end", 0.95), intent: yes(0.1), c1: score(3) }).D)
    assert.deepEqual([decided(ended), ended.t.beats], [["decide:decision"], []])
    // unclear: the action under HI, a vague line, or no score for a judged action → the decide LLM, its answer stands
    yield* Effect.forEach(
      [
        { next: choice("strike", 0.6), intent: yes(0.9), c1: score(3) },
        { next: choice("strike", 0.9), intent: yes(0.5), c1: score(3) },
        { next: choice("end", 0.9), intent: yes(0.5), c1: score(3) },
      ],
      (answers) =>
        turn(fighting, scripted(answers).D, { next: "rest" }).pipe(
          Effect.map((r) => {
            assert.deepEqual(decided(r), ["decide:decision", "decide"])
            assert.deepEqual(
              r.t.beats.map((b) => b.next),
              ["rest"],
            )
          }),
        ),
    )
    // an LLM-mode decision model sends nothing in front of decide: the decide call is already one structured call
    const llm = scripted({ next: choice("strike"), intent: yes(0.9), c1: score(3) }, "llm")
    const sent = yield* turn(fighting, llm.D, { next: "rest" })
    assert.deepEqual(decided(sent), ["decide"])
    assert.equal(llm.asked(), 0)
    // no action available: `end` is the only answer, settled with no call at all
    const shut: Card = {
      ...fighting,
      rules: { ...fighting.rules, actions: fighting.rules.actions.map((a) => ({ ...a, when: { any: [] } })) },
    }
    const idle = scripted({ next: choice("end", 0.95), intent: yes(0.1) })
    const none = yield* turn(shut, idle.D, { next: "rest" })
    assert.deepEqual([decided(none), none.t.beats, idle.asked()], [[], [], 0])
  }),
)

it("makeCard: no action takes decide's `end`", () => {
  assert.throws(() => makeCard({ fields, actions: [{ id: "end", text: "End", do: [] }] }), /end is reserved/)
})

it("makeCard: a readout writes declared fields with values they hold; a score writes a number field", () => {
  const rules = (readout: unknown) => ({ fields, actions: [], readouts: [readout] }) as Card["rules"]
  assert.throws(
    () => makeCard(rules({ kind: "boolean", id: "b", text: "?", yes: [{ path: "nope", set: true }] })),
    /nope is not a field/,
  )
  assert.throws(
    () => makeCard(rules({ kind: "boolean", id: "b", text: "?", no: [{ path: "open", set: 1 }] })),
    /open cannot take 1/,
  )
  assert.throws(
    () =>
      makeCard(rules({ kind: "score", id: "s", text: "?", levels: ["a", "b"], into: { path: "open", mode: "set" } })),
    /not an int or number field/,
  )
  // five levels set from -2: within mood's bounds; from 0 they leave them
  makeCard(
    rules({
      kind: "score",
      id: "s",
      text: "?",
      levels: ["a", "b", "c", "d", "e"],
      into: { path: "mood", mode: "set", offset: -2 },
    }),
  )
  assert.throws(
    () =>
      makeCard(
        rules({
          kind: "score",
          id: "s",
          text: "?",
          levels: ["a", "b", "c", "d", "e"],
          into: { path: "mood", mode: "set" },
        }),
      ),
    /mood cannot take 3/,
  )
})
