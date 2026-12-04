// The decision model in front of check (src/decision.ts, session.ts `check`): the verdict rule alone, then turns on the
// self-check card with one guard line and `li` open, the decision model scripted (provider `fakeDecision`).
import { test } from "vite-plus/test"
import { ConnectionError, fake, fakeDecision, type BoundDecision } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { assemble, preparedOf } from "../src/assembly.ts"
import { checkQuestions, checkVerdict } from "../src/decision.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { callsFor } from "../src/pipeline/calls.ts"
import { emitting } from "../src/pipeline/events.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, full, plain as player } from "./cards/index.ts"

const rule = full.guard[0]
function b(probability: number) {
  return { type: "boolean" as const, probability }
}

test("The verdict: settled only when every answer is clear", () => {
  const v = (answers: Record<string, unknown>, must: string[] = []) => checkVerdict(answers, ["R"], ["a", "b"], must)
  const clear = { g0: b(0.05), o0: b(0.9), o1: b(0.1) }
  assert.deepEqual(v(clear), { pass: true, fired: ["a"], p: { rules: { R: 0.05 }, open: { a: 0.9, b: 0.1 } } })
  assert.equal(v(clear, ["a"]).pass, true)
  assert.equal(v(clear, ["b"]).pass, false) // a must not clearly conveyed
  assert.equal(v({ ...clear, g0: b(0.25) }).pass, false) // a guard at LO is not clear
  assert.equal(v({ ...clear, o1: b(0.5) }).pass, false) // one middle answer
  assert.equal(v({ ...clear, o1: { type: "refusal" } }).pass, false) // no probability
  assert.deepEqual(v({ ...clear, o1: { type: "refusal" } }).p.open, { a: 0.9, b: null })
  assert.equal(checkVerdict({}, [], [], []).pass, true) // nothing asked, nothing to settle (check is not run then)
  // the builder: <world> above <draft>, one question per rule and per open id (two layers of one id ask together)
  const q = checkQuestions({
    world: "<world>\nW\n</world>",
    draft: "D",
    rules: ["R"],
    open: [
      { id: "a", text: "A1" },
      { id: "a", text: "A2" },
    ],
  })
  assert.equal(q.state, "<world>\nW\n</world>\n\n<draft>\nD\n</draft>")
  assert.deepEqual(Object.keys(q.questions), ["g0", "o0"])
  assert.deepEqual(
    [q.questions["g0"].instructions, q.questions["o0"].instructions],
    [
      "只评判 <draft> 里的正文；<world> 只是背景，不算正文。<draft> 是否违反了下面这条规则？\n规则：R",
      "只看 <draft> 里的正文，<world> 只是背景。正文是否向读者传达了下面这条设定的实质内容？转述或清楚的暗示都算，只是气氛相近不算。\n设定：A1\nA2",
    ],
  )
})

// ───────── In the turn ─────────
let llmCheck = { fired: [] as string[], violated: [] as string[] }

test("One turn where the guard line holds and `li` is open (a greeting at bond 8 opens its window", async () => {
  const model = fake((o) => {
    const doc = readStage(o)
    return doc.phase === "check"
      ? { text: JSON.stringify(llmCheck) }
      : defaultAnswer(doc, { notes: "N", options: [], scene: { place: "P", present: [] }, people: [] })
  })
  /** One turn where the guard line holds and `li` is open (a greeting at bond 8 opens its window, as test/loop.test.ts t9). */
  const turn = (decision?: () => BoundDecision | undefined) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const S = makeSession({ card: full, rows: () => player, model: () => model, decision })
        const g = S.greet({ text: "G", do: [{ path: "bond", set: 8 }, { event: "warmth:close" }] }).node!
        const events: Event[] = []
        const t = yield* outcome(
          S.act(g.turn.id, { text: "wait" }).pipe(Stream.tap((e) => Effect.sync(() => void events.push(e)))),
        )
        const calls = events.flatMap((e) => (e.kind === "call" ? [e] : []))
        return { t, calls, phases: calls.map((c) => (c.via ? `${c.phase}:${c.via}` : c.phase)) }
      }),
    )
  // clear pass: no LLM check, `fired` from the decision
  {
    const r = await turn(() => scripted({ g0: 0.03, o0: 0.92 }))
    // decide's pre-check goes unanswered here (no `next`): its LLM decides
    assert.deepEqual(r.phases, [
      "lookup:decision",
      "decide:decision",
      "decide",
      "direct",
      "narrate",
      "check:decision",
      "record",
    ])
    assert.deepEqual([r.t.fired, r.t.violated], [[{ id: "li", layer: 3 }], []])
    const c = r.calls.findLast((c) => c.via)!
    assert.deepEqual(c.out, {
      lines: [
        { label: rule, p: 0.03 },
        { label: "li", p: 0.92 },
      ],
      verdict: "pass",
    })
    assert.deepEqual(c.msgs, [{ role: "user", content: sent.at(-1)!.state }])
    assert.ok(sent.at(-1)!.state.startsWith("<world>") && sent.at(-1)!.state.endsWith("hello world\n</draft>"))
    assert.ok(sent.at(-1)!.questions.some((q) => q.includes(rule)))
    assert.ok(sent.at(-1)!.questions.some((q) => q.includes(full.lore.find((e) => e.id === "li")!.layers![2])))
  }
  // one answer in the middle: the LLM check runs and its verdict stands whole
  {
    llmCheck = { fired: [], violated: [] }
    const r = await turn(() => scripted({ g0: 0.03, o0: 0.5 }))
    assert.deepEqual(r.phases, [
      "lookup:decision",
      "decide:decision",
      "decide",
      "direct",
      "narrate",
      "check:decision",
      "check",
      "record",
    ])
    assert.equal((r.calls.findLast((c) => c.via)!.out as { verdict: string }).verdict, "escalate")
    assert.deepEqual([r.t.fired, r.t.violated], [[], []])
  }
  // a failed decision call (and a model that could not be made): the LLM check runs, the failure is on the call
  {
    llmCheck = { fired: ["li"], violated: [] }
    const boom = fakeDecision(() => {
      throw new Error("upstream down")
    })
    for (const [decision, why] of [
      [() => boom, /upstream down/],
      [
        () => {
          throw new ConnectionError({ code: "provider-no-key", message: "decision model: no key" })
        },
        /no key/,
      ],
    ] as const) {
      const r = await turn(decision)
      assert.deepEqual(r.phases.slice(0, 2), ["lookup:decision", "lookup"])
      assert.deepEqual(r.phases.slice(-3), ["check:decision", "check", "record"])
      const out = r.calls.findLast((c) => c.via)!.out as { verdict: string; error: string; lines: unknown[] }
      assert.equal(out.verdict, "escalate")
      assert.match(out.error, why)
      assert.deepEqual(out.lines, [])
      assert.deepEqual(r.t.fired, [{ id: "li", layer: 3 }])
    }
  }
  // no decision model: the turn as before
  let prechecks = 0
  const llm = fakeDecision(() => {
    prechecks++
    return {}
  }, "llm")
  for (const decision of [undefined, () => undefined, () => llm]) {
    const r = await turn(decision)
    assert.ok(r.calls.every((c) => c.via !== "decision"))
    assert.ok(r.calls.some((c) => c.phase === "lookup"))
    assert.deepEqual(r.t.fired, [{ id: "li", layer: 3 }])
  }
  assert.equal(prechecks, 0)
  await assert.rejects(
    turn(() => {
      throw new TypeError("decision configuration invariant")
    }),
    /decision configuration invariant/,
  )
})

test("a Decision request prepared before Stop refuses to send when executed afterwards", async () => {
  const halt = makeSignal()
  let sent = 0
  const calls = callsFor(assemble(preparedOf(chat), {}), {
    model: () => assert.fail("unexpected language model"),
    decision: () =>
      fakeDecision(() => {
        sent++
        return { reply: b(1) }
      }, "llm"),
  })
  const run = emitting(
    (emit) =>
      Effect.gen(function* () {
        const decision = yield* calls.resolveDecision("check", emit)
        assert.ok(decision)
        const request = decision.decide("hello", { reply: { type: "boolean", instructions: "Is it a greeting?" } })
        halt.send({ kind: "stop" })
        const result = yield* Effect.result(request)
        assert.ok(result._tag === "Failure")
        assert.match(result.failure.message, /the run was stopped/)
      }),
    () => {},
    halt.signal,
  )
  await Effect.runPromise(Stream.runDrain(run))
  assert.equal(sent, 0)
})

test("a Stop while opening or answering a Decision ends the turn without a fallback call", async () => {
  for (const stopAt of ["open", "answer"] as const) {
    const halt = makeSignal()
    let sent = 0
    const decision = fakeDecision(() => {
      sent++
      halt.send({ kind: "stop" })
      throw new Error("connection closed")
    })
    const session = makeSession({
      card: {
        ...chat,
        lore: [{ id: "gate", layers: ["The gate is locked."], unlock: { all: [] }, offer: { any: [] } }],
      },
      rows: () => ({}),
      decision: () => {
        if (stopAt === "open") halt.send({ kind: "stop" })
        return decision
      },
      model: (phase) =>
        assert.fail(`${phase} requested its language model (stop at ${stopAt}, stopped=${halt.signal.stopped()})`),
    })
    const root = session.greet({ text: "Opening." }).node!
    const events = await Effect.runPromise(Stream.runCollect(session.act(root.id, { text: "gate" }, halt.signal)))
    assert.equal(sent, stopAt === "open" ? 0 : 1)
    assert.ok(events.filter((e) => e.kind === "stage" && e.phase === "lookup").length <= 1)
    const calls = events.filter((e) => e.kind === "call")
    assert.ok(calls.every((c) => c.via === "decision" && !c.fault))
    if (stopAt === "open") assert.equal(calls.length, 0)
    assert.equal(session.log.nodes.size, 1)
  }
})

const sent: { state: string; questions: string[] }[] = []

const scripted = (answers: Record<string, number>): BoundDecision =>
  fakeDecision((call) => {
    assert.ok(typeof call.state === "string")
    sent.push({
      state: call.state,
      questions: Object.values(call.questions).map((q) => q.instructions),
    })
    // lookup's questions (`u<i>`) answered no: its pass settles with nothing to read, no LLM lookup
    return Object.fromEntries(
      Object.keys(call.questions).flatMap((k) => {
        const p = answers[k] ?? (k.startsWith("u") ? 0.1 : undefined)
        return p === undefined ? [] : [[k, b(p)]]
      }),
    )
  })
