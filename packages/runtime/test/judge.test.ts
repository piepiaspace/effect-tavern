// #314 slice A: an author's `judge` read by the decision model. An on_demand entry's surfaces it in lookup (never matched
// or listed); an automatic theater's skips it only on a clear no. The decision model is scripted (provider `fakeDecision`).
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { fake, fakeDecision, type BoundDecision, type FakeCall, type ScriptedAnswers } from "@effect-tavern/provider"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { catalogBlock, contextLookup, loreResource } from "../src/context.ts"
import { lookupQuestions } from "../src/decision.ts"
import { ProductId } from "../src/ids.ts"
import { validate, type Product } from "../src/product.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const JUDGE = "当对话出现试探或言不由衷时 zzz"
const lore = (id: string, judge?: string): Card["lore"][number] => ({
  id,
  title: `${id} title`,
  layers: [`${id} body`],
  unlock: { all: [] },
  offer: { any: [] },
  ...(judge && { judge }),
})
const yes = (probability: number) => ({ type: "boolean" as const, probability })
const run = (S: ReturnType<typeof makeSession>, from: Parameters<ReturnType<typeof makeSession>["act"]>[0]) => {
  const calls: Extract<Event, { kind: "call" }>[] = []
  return outcome(
    S.act(from, { text: "她在试探我" }).pipe(
      Stream.tap((e) =>
        Effect.sync(() => {
          if (e.kind === "call") calls.push(e)
        }),
      ),
    ),
  ).pipe(Effect.map((t) => ({ t, calls })))
}

it.effect("a judge stays out of literal matching and the catalog line; the question asks it instead of the title", () =>
  Effect.sync(() => {
    const look = contextLookup([loreResource({ id: "j", title: "J", layers: ["body"], judge: JUDGE }, 1)], [])
    assert.deepEqual(look.search("zzz"), [])
    const view = look.catalog("zzz")
    assert.ok(view.complete)
    assert.ok(!catalogBlock(view).includes("zzz"))
    const q = lookupQuestions({ scene: "", input: { text: "hi" }, units: view.units })
    assert.deepEqual(q.asked, [{ resourceId: "card:j", label: "J", judge: JUDGE }])
    assert.ok(q.questions.u0.instructions.endsWith(JUDGE))
    assert.ok(!q.questions.u0.instructions.includes("J\n") && !q.questions.u0.instructions.endsWith("J"))
  }),
)

it.effect("judge is allowed on on_demand entries and automatic theaters only", () =>
  Effect.sync(() => {
    assert.throws(() => decodeCard({ ...chat, lore: [{ ...lore("a", JUDGE), activation: "always" }] }), /on_demand/)
    assert.throws(
      () => decodeCard({ ...chat, lore: [{ ...lore("a", JUDGE), access: { model: false, player: true } }] }),
      /model-readable/,
    )
    decodeCard({ ...chat, lore: [lore("a", JUDGE)] })
    const theater: Product = { id: ProductId.make("aside"), role: "theater", text: "aside", shape: { kind: "text" } }
    validate({ ...theater, judge: JUDGE })
    assert.throws(() => validate({ ...theater, trigger: "demand", judge: JUDGE }), /automatic theater/)
    assert.throws(() => validate({ ...theater, role: "chronicle", judge: JUDGE }), /automatic theater/)
  }),
)

// lookup on an llm decision model: the plain catalog is not pre-checked; the judged entries alone go to one call,
// what clears HI is delivered, and the LLM lookup still runs for the rest. When every unread entry is judged and
// answered, lookup settles with no LLM call.
const lookupSession = (entries: Card["lore"], decision: BoundDecision) => {
  const lookup: FakeCall[] = []
  const light = fake((o) => {
    lookup.push(o)
    return { text: "Context ready." }
  })
  const other = fake((o) => defaultAnswer(readStage(o)))
  const S = makeSession({
    card: { ...chat, lore: entries, products: [] },
    rows: () => ({}),
    model: (p) => (p === "lookup" ? light : other),
    decision: () => decision,
  })
  return { S, g: S.greet({ text: "opening" }).node!, lookup }
}
it.effect("llm mode: only judged entries are asked, hits over HI delivered, the rest left to the LLM lookup", () =>
  Effect.gen(function* () {
    const asked: string[][] = []
    const decision = fakeDecision((c) => {
      asked.push(Object.values(c.questions).map((q) => q.instructions))
      return Object.fromEntries(
        Object.entries(c.questions).map(([k, q]) => [k, yes(q.instructions.includes("hit") ? 0.9 : 0.6)]),
      ) as ScriptedAnswers
    }, "llm")
    const mixed = lookupSession([lore("a"), lore("b"), lore("j", `hit ${JUDGE}`), lore("k", JUDGE)], decision)
    const { t, calls } = yield* run(mixed.S, mixed.g.id)
    assert.equal(asked.length, 1)
    assert.deepEqual(asked[0].length, 2) // j and k: a and b are never pre-checked
    assert.ok(asked[0].every((q) => q.includes(JUDGE)))
    assert.deepEqual(
      t.deliveries.map((d) => d.resourceId),
      ["card:j"], // k at 0.6 is under HI
    )
    assert.equal(mixed.lookup.length, 1)
    const row = calls.find((c) => c.via === "decision")!
    assert.deepEqual([row.phase, (row.out as { verdict: string }).verdict], ["lookup", "escalate"])

    asked.length = 0
    const judged = lookupSession([lore("j", `hit ${JUDGE}`), lore("k", JUDGE)], decision)
    const settled = yield* run(judged.S, judged.g.id)
    assert.equal(asked.length, 1)
    assert.equal(judged.lookup.length, 0)
    assert.deepEqual(
      settled.t.deliveries.map((d) => d.resourceId),
      ["card:j"],
    )
  }),
)

it.effect("native mode: one call over the whole catalog, a judged entry over HI, a plain one over LOOKUP", () =>
  Effect.gen(function* () {
    const asked: string[][] = []
    const decision = fakeDecision((c) => {
      asked.push(Object.values(c.questions).map((q) => q.instructions))
      return Object.fromEntries(Object.keys(c.questions).map((k) => [k, yes(0.6)])) as ScriptedAnswers
    })
    const s = lookupSession([lore("a"), lore("j", JUDGE)], decision)
    const { t, calls } = yield* run(s.S, s.g.id)
    assert.equal(asked.length, 1)
    assert.equal(asked[0].length, 2)
    assert.equal(s.lookup.length, 0)
    assert.deepEqual(
      t.deliveries.map((d) => d.resourceId),
      ["card:a"],
    )
    // the judged line carries its own threshold (HI); the plain one reads against lookup's own
    assert.deepEqual((calls.find((c) => c.via === "decision")!.out as { lines: unknown }).lines, [
      { label: "a title", p: 0.6, read: true },
      { label: "j title", p: 0.6, band: [0.75, 0.75] },
    ])
  }),
)

// An automatic theater with a judge, its `when` holding: skipped only on a clear no (P < LO); a middle or clear yes, a
// failed or blocked call, or no decision model all generate it. A plain theater beside it is never asked about.
const theaterRun = (decision: BoundDecision | undefined) =>
  Effect.gen(function* () {
    const products: Product[] = [
      { id: ProductId.make("aside"), role: "theater", text: "aside", shape: { kind: "text" }, on: true, judge: JUDGE },
      { id: ProductId.make("plain"), role: "theater", text: "plain", shape: { kind: "text" }, on: true },
    ]
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside", plain: "a line" }))
    const S = makeSession({
      card: { ...chat, products },
      rows: () => ({}),
      model: () => model,
      ...(decision && { decision: () => decision }),
    })
    return yield* run(S, S.log.head)
  })
const gate = (answer: () => ScriptedAnswers, mode: "native" | "llm" = "native") => {
  const asked: string[][] = []
  return {
    asked,
    decision: fakeDecision((c) => {
      asked.push(Object.keys(c.questions))
      return answer()
    }, mode),
  }
}
it.effect("an automatic theater is skipped only on a clear no", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(["native", "llm"] as const, (mode) =>
      Effect.gen(function* () {
        const no = gate(() => ({ aside: yes(0.1) }), mode)
        const { t, calls } = yield* theaterRun(no.decision)
        assert.deepEqual(no.asked, [["aside"]])
        assert.equal(t.products.aside, undefined)
        assert.equal(t.products.plain, "a line")
        assert.deepEqual(t.stages?.theater, { status: "committed" })
        assert.ok(!calls.some((c) => c.product === "aside"))
        const row = calls.find((c) => c.via === "decision")!
        assert.equal(row.phase, "record")
        // read against LO alone: the row says so (the inspector's default for a record row is LO and HI)
        assert.deepEqual((row.out as { lines: unknown }).lines, [{ label: "aside", p: 0.1, band: [0.25, 0.25] }])
      }),
    )
    yield* Effect.forEach([0.6, 0.9], (p) =>
      theaterRun(gate(() => ({ aside: yes(p) })).decision).pipe(
        Effect.map(({ t }) => assert.equal(t.products.aside, "an aside")),
      ),
    )
    const failing = [
      () => {
        throw new Error("upstream down")
      },
      () => {
        throw Object.assign(new Error("blocked"), {
          name: "AI_APICallError",
          statusCode: 400,
          responseBody: JSON.stringify({ error: { code: "safety" } }),
        })
      },
    ]
    const errors = yield* Effect.forEach(failing, (answer) =>
      theaterRun(gate(answer).decision).pipe(
        Effect.map(({ t, calls }) => {
          assert.equal(t.products.aside, "an aside")
          assert.deepEqual(t.stages?.theater, { status: "committed" })
          return (calls.find((c) => c.via === "decision")!.out as { error: string }).error
        }),
      ),
    )
    assert.deepEqual(errors, ["upstream down", "blocked:safety"])
    assert.equal((yield* theaterRun(undefined)).t.products.aside, "an aside")
  }),
)

it.effect("a blank judge is no judge: nothing is asked and the theater generates", () =>
  Effect.gen(function* () {
    let asked = 0
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        products: [
          {
            id: ProductId.make("aside"),
            role: "theater",
            text: "aside",
            shape: { kind: "text" },
            on: true,
            judge: " \n ",
          },
        ],
      },
      rows: () => ({}),
      model: () => model,
      decision: () =>
        fakeDecision(() => {
          asked++
          return { aside: yes(0.05) }
        }),
    })
    const { t, calls } = yield* run(S, S.log.head)
    assert.deepEqual([asked, t.products.aside], [0, "an aside"])
    assert.ok(!calls.some((c) => c.via === "decision"))
  }),
)

it.effect("every automatic theater skipped is not a failure", () =>
  Effect.gen(function* () {
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        products: [
          {
            id: ProductId.make("aside"),
            role: "theater",
            text: "aside",
            shape: { kind: "text" },
            on: true,
            judge: JUDGE,
          },
        ],
      },
      rows: () => ({}),
      model: () => model,
      decision: () => fakeDecision(() => ({ aside: yes(0.05) })),
    })
    const { t } = yield* run(S, S.log.head)
    assert.deepEqual([t.products, t.stages?.theater], [{}, undefined])
  }),
)

it.effect("a rerun of a theater its judge skipped generates it, with no decision call", () =>
  Effect.gen(function* () {
    let asked = 0
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        products: [
          {
            id: ProductId.make("aside"),
            role: "theater",
            text: "aside",
            shape: { kind: "text" },
            on: true,
            judge: JUDGE,
          },
        ],
      },
      rows: () => ({}),
      model: () => model,
      decision: () =>
        fakeDecision(() => {
          asked++
          return { aside: yes(0.1) }
        }),
    })
    const { t } = yield* run(S, S.log.head)
    assert.deepEqual([asked, t.products], [1, {}])
    const again = yield* outcome(S.runStage({ kind: "runStage", stage: "theater", node: t.id }))
    assert.deepEqual([asked, again.products.aside], [1, "an aside"])
  }),
)
