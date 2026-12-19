// #314 slice A: an author's `judge` read by the decision model. An on_demand entry's surfaces it in lookup (never matched
// or listed); an automatic theater's skips it only on a clear no. The decision model is scripted (provider `fakeDecision`).
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { fake, fakeDecision, type BoundDecision, type FakeCall, type ScriptedAnswers } from "@effect-tavern/provider"
import { makeSession, outcome, type Event, type Turn } from "../src/session.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { catalogBlock, contextLookup, loreResource } from "../src/context.ts"
import { lookupQuestions } from "../src/decision.ts"
import { PackId, ProductId } from "../src/ids.ts"
import { validateTheater, type Theater } from "../src/theater.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage, safetyBlocked } from "../support/script.ts"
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
const run = (S: ReturnType<typeof makeSession>, from: Turn["id"] | null) => {
  const calls: Extract<Event, { kind: "call" }>[] = []
  return outcome(
    S.perform({ kind: "advance", parent: from, input: { text: "她在试探我" } }).pipe(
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
    const theater: Theater = { id: ProductId.make("aside"), text: "aside" }
    validateTheater({ ...theater, judge: JUDGE })
    assert.throws(() => validateTheater({ ...theater, trigger: "demand", judge: JUDGE }), /automatic theater/)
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
    card: { ...chat, lore: entries, theaters: [] },
    rows: () => ({}),
    model: (p) => (p === "lookup" ? light : other),
    decision: () => decision,
  })
  return { S, g: laid(S, { text: "opening" }).node!, lookup }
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
    const theaters: Theater[] = [
      { id: ProductId.make("aside"), text: "aside", on: true, judge: JUDGE },
      { id: ProductId.make("plain"), text: "plain", on: true },
    ]
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside", plain: "a line" }))
    const S = makeSession({
      card: { ...chat, theaters },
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
        assert.equal(t.theaters.aside, undefined)
        assert.equal(t.theaters.plain, "a line")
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
        Effect.map(({ t }) => assert.equal(t.theaters.aside, "an aside")),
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
          assert.equal(t.theaters.aside, "an aside")
          assert.deepEqual(t.stages?.theater, { status: "committed" })
          return (calls.find((c) => c.via === "decision")!.out as { error: string }).error
        }),
      ),
    )
    assert.deepEqual(errors, ["upstream down", "blocked:safety"])
    assert.equal((yield* theaterRun(undefined)).t.theaters.aside, "an aside")
  }),
)

it.effect("a blank judge is no judge: nothing is asked and the theater generates", () =>
  Effect.gen(function* () {
    let asked = 0
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        theaters: [
          {
            id: ProductId.make("aside"),
            text: "aside",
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
    assert.deepEqual([asked, t.theaters.aside], [0, "an aside"])
    assert.ok(!calls.some((c) => c.via === "decision"))
  }),
)

it.effect("every automatic theater skipped is not a failure", () =>
  Effect.gen(function* () {
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        theaters: [
          {
            id: ProductId.make("aside"),
            text: "aside",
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
    assert.deepEqual([t.theaters, t.stages?.theater], [{}, undefined])
  }),
)

it.effect("a rerun of a theater its judge skipped generates it, with no decision call", () =>
  Effect.gen(function* () {
    let asked = 0
    const model = fake((o) => defaultAnswer(readStage(o), { aside: "an aside" }))
    const S = makeSession({
      card: {
        ...chat,
        theaters: [
          {
            id: ProductId.make("aside"),
            text: "aside",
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
    assert.deepEqual([asked, t.theaters], [1, {}])
    const again = yield* outcome(S.perform({ kind: "runStage", stage: "theater", node: t.id }))
    assert.deepEqual([asked, again.theaters.aside], [1, "an aside"])
  }),
)

it.effect(
  "blocked native decision on a judged pack entry with section escalates to single-step obj with adjacent scene and [judge], while settled low-probability rejection never leaks judge",
  () =>
    Effect.gen(function* () {
      const styleJudge = "当前场景进入亲密或古风戏码时启用"
      const pack = {
        id: PackId.make("p1"),
        name: "p1",
        entries: [
          {
            id: "style",
            title: "古风文风",
            text: "请用古白话行文。",
            activation: "on_demand" as const,
            residency: "window" as const,
            judge: styleJudge,
            sections: [{ id: "few", title: "示例片段", text: "花房玉茎示例。" }],
          },
        ],
      }
      // 1) Blocked native decision -> single-step calls.obj (no run_code), receives adjacent scene + [judge] + section, delivers both
      const blockedLookupCalls: FakeCall[] = []
      const blockedSession = makeSession({
        card: { ...chat, lore: [], theaters: [] },
        rows: () => ({ pack }),
        model: (p) =>
          p === "lookup"
            ? fake((o) => {
                blockedLookupCalls.push(o)
                return { text: JSON.stringify({ deliver: ["pack:p1/style", "pack:p1/style#few"] }) }
              })
            : fake((o) => defaultAnswer(readStage(o))),
        decision: () => ({
          mode: "native",
          modelId: "fake-decision",
          decide: () => Effect.fail(safetyBlocked()),
        }),
      })
      const g1 = laid(blockedSession, { text: "太虚宗主峰，涵玉殿内暖香袅袅。" }).node!
      const res1 = yield* run(blockedSession, g1.id)
      assert.equal(blockedLookupCalls.length, 1)
      assert.ok(
        !blockedLookupCalls[0].tools?.length,
        "small catalog with section should use single-step obj, not run_code",
      )
      const prompt1 = JSON.stringify(blockedLookupCalls[0].prompt)
      assert.ok(
        prompt1.includes("太虚宗主峰，涵玉殿内暖香袅袅。"),
        "lookup without director must receive adjacent scene",
      )
      assert.ok(prompt1.includes(`[judge: ${styleJudge}]`), "unsettled judge must pass through to fallback lookup")
      assert.ok(prompt1.includes("pack:p1/style#few"), "unread entry sections must appear in catalog")
      assert.deepEqual(
        res1.t.deliveries.map((d) => d.resourceId),
        ["pack:p1/style", "pack:p1/style#few"],
      )

      // 2) Normal low-probability settlement (llm decision settled judged entry, plain entry still escalates) -> judge must NOT leak
      const settledLookupCalls: FakeCall[] = []
      const settledSession = makeSession({
        card: { ...chat, lore: [lore("plain")], theaters: [] },
        rows: () => ({ pack }),
        model: (p) =>
          p === "lookup"
            ? fake((o) => {
                settledLookupCalls.push(o)
                return { text: JSON.stringify({ deliver: [] }) }
              })
            : fake((o) => defaultAnswer(readStage(o))),
        decision: () =>
          fakeDecision((c) => Object.fromEntries(Object.keys(c.questions).map((k) => [k, yes(0.1)])), "llm"),
      })
      const g2 = laid(settledSession, { text: "寻常午后。" }).node!
      yield* run(settledSession, g2.id)
      assert.equal(settledLookupCalls.length, 1)
      const prompt2 = JSON.stringify(settledLookupCalls[0].prompt)
      assert.ok(!prompt2.includes(styleJudge), "settled judged entry must not leak [judge] to downstream lookup")
    }),
)

it.effect(
  "incomplete catalog Matching <input> carries [judge] when includeJudge is true, and Phase 1 decision block disables host.decide in Phase 3 run_code",
  () =>
    Effect.gen(function* () {
      // 1) Incomplete catalog (`complete: false`) preserves `judge` on search matches when `includeJudge: true`
      const many = Array.from({ length: 260 }, (_, i) =>
        loreResource(
          {
            id: `e${i}`,
            title: i === 0 ? "古风文风" : `条目 ${i}`,
            layers: [i === 0 ? "古白话行文规范" : `正文 ${i}`],
            ...(i === 0 && { judge: "亲密古风戏码时启用" }),
          },
          1,
        ),
      )
      const look = contextLookup(many, [])
      const view = look.catalog("古风文风", { includeJudge: true })
      assert.equal(view.complete, false)
      assert.ok(!catalogBlock(view).includes("[judge:"))
      assert.ok(catalogBlock(view, { includeJudge: true }).includes("[judge: 亲密古风戏码时启用]"))

      // 2) Phase 1 decision block disables `host.decide` in Phase 3 `run_code` (returns null, zero retry)
      let decideCalls = 0
      const S = makeSession({
        card: {
          ...chat,
          // an incomplete catalog is what sends lookup to Code Mode
          lore: [lore("j", "亲密古风戏码时启用"), ...Array.from({ length: 260 }, (_, i) => lore(`e${i}`))],
          theaters: [],
        },
        rows: () => ({}),
        runCodeModeEffect: bunRunCodeModeEffect,
        model: (p) =>
          p === "lookup"
            ? fake(() => ({
                text: "",
                toolCalls: [
                  {
                    name: "run_code",
                    input: {
                      code: 'const ans = await host.decide({ q: { type: "boolean", instructions: "test?" } }, "ctx"); if (ans !== null) throw new Error("expected null"); return ans',
                    },
                  },
                  { name: "commit", input: { deliver: [] } },
                ],
              }))
            : fake((o) => defaultAnswer(readStage(o))),
        decision: () => ({
          mode: "native",
          modelId: "fake-decision",
          decide: () => {
            decideCalls++
            return Effect.fail(safetyBlocked())
          },
        }),
      })
      const g = laid(S, { text: "开场。" }).node!
      const { t } = yield* run(S, g.id)
      assert.equal(decideCalls, 1, "Phase 3 run_code must not re-invoke a blocked decision model")
      assert.deepEqual(
        t.stages?.lookup,
        { status: "committed" },
        "run_code must observe host.decide() === null and commit cleanly",
      )
    }),
)
