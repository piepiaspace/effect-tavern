import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeDecision, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import type { Card } from "../src/card.ts"
import type { ExecutionMode } from "../src/plan.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { laid } from "../support/perform.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const entries: Card["lore"] = [
  { id: "a", title: "A", summary: "First subject.", text: "A body." },
  { id: "b", title: "B", summary: "Second subject.", text: "B body." },
]
const fixture = (
  reply: (call: FakeCall) => FakeReply,
  probabilities: readonly number[] | null = [0.95, 0.5],
  patch: {
    readonly lore?: Card["lore"]
    readonly mode?: ExecutionMode | "undeclared"
    readonly tools?: boolean
  } = {},
) => {
  const slow: FakeCall[] = []
  let decisions = 0
  const lookup = fake((call) => {
    slow.push(call)
    return reply(call)
  })
  const other = fake((call) => defaultAnswer(readStage(call)))
  const session = makeSession({
    card: {
      ...chat,
      lore: patch.lore ?? entries,
      theaters: [],
      ...(patch.mode !== "undeclared" && { pipeline: { lookup: true } }),
    },
    ...(patch.mode !== "undeclared" && { execution: () => ({ lookup: (patch.mode as ExecutionMode) ?? "direct" }) }),
    rows: () => ({}),
    model: (phase) => (phase === "lookup" ? { ...lookup, tools: patch.tools ?? true } : other),
    decision: probabilities
      ? () =>
          fakeDecision(({ questions }) => {
            decisions++
            return Object.fromEntries(
              Object.keys(questions).map((key, i) => [
                key,
                {
                  type: "boolean",
                  probability: probabilities[i] ?? 0.05,
                },
              ]),
            )
          })
      : undefined,
  })
  const root = laid(session, { text: "Shuen arrived with a tall attendant." }).node!
  const events: Event[] = []
  const run = (signal = makeSignal().signal) =>
    Effect.runPromise(
      outcome(
        session
          .perform(
            {
              kind: "advance",
              parent: root.id,
              input: { text: "Ask her about it." },
            },
            signal,
          )
          .pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                events.push(event)
              }),
            ),
          ),
      ),
    )
  const head = () => session.log.nodes.get(session.log.head!)!
  const decisionOut = () =>
    events.find((e) => e.kind === "call" && e.via === "decision") as Extract<Event, { kind: "call" }> & {
      out: { verdict: string; fallback?: string[]; lines: { read?: true }[] }
    }
  return { run, slow, decisions: () => decisions, head, decisionOut }
}
const selected = (node: ReturnType<ReturnType<typeof fixture>["head"]>) => node.deliveries.map((r) => r.resourceId)

test("slow success owns the final selection and preserves an uncommitted fast fallback in the trace", async () => {
  const f = fixture(() => ({ text: JSON.stringify({ deliver: ["card:b"] }) }))
  const node = await f.run()
  assert.deepEqual(selected(node), ["card:b"])
  assert.equal(f.decisions(), 1)
  assert.equal(f.slow.length, 1)
  assert.equal(f.decisionOut().out.verdict, "escalate")
  assert.deepEqual(f.decisionOut().out.fallback, ["A — First subject."])
  assert.ok(f.decisionOut().out.lines.every((line) => !line.read))
  assert.equal(node.frozenPlan?.lookup, "direct")
  assert.deepEqual(readStage(f.slow[0]).tools, [])
})

test("slow evidence can reconsider a judged fast miss without a closed lookup scope", async () => {
  const lore = [{ ...entries[0], judge: "Does new evidence implicate A?" }, entries[1]]
  const f = fixture(
    (call) => {
      const prompt = call.prompt.map(fakeText).join("\n")
      assert.match(prompt, /card:a \| A — First subject/)
      return { text: JSON.stringify({ deliver: ["card:a"] }) }
    },
    [0.02, 0.5],
    { lore },
  )
  assert.deepEqual(selected(await f.run()), ["card:a"])
  assert.equal(f.decisionOut().out.verdict, "escalate")
})

for (const malformed of [false, true]) {
  test(`slow ${malformed ? "invalid JSON" : "upstream failure"} commits only the validated fast fallback`, async () => {
    const f = fixture(() => {
      if (!malformed) throw new Error("lookup transport failed")
      return { text: "this is not JSON" }
    })
    const node = await f.run()
    assert.deepEqual(selected(node), ["card:a"])
    assert.equal(node.stages?.lookup?.status, "failed")
    assert.ok(node.stages?.lookup?.error)
    assert.equal(f.decisionOut().out.verdict, "escalate")
    assert.equal(f.slow.length, 1)
    assert.deepEqual(node.read, [{ id: "a", layer: 1 }])
  })
}

test("a failed slow lookup without a decision model leaves an empty selection", async () => {
  const f = fixture(() => ({ text: "invalid" }), null)
  const node = await f.run()
  assert.deepEqual(selected(node), [])
  assert.equal(node.stages?.lookup?.status, "failed")
  assert.equal(f.decisions(), 0)
})

test("Stop during the slow stage drops a validated fast fallback", async () => {
  const halt = makeSignal()
  const f = fixture(() => {
    halt.send({ kind: "stop" })
    throw new Error("cancelled by Stop")
  })
  await f.run(halt.signal)
  assert.deepEqual(selected(f.head()), [])
  assert.equal(f.head().proseStatus, "stopped")
  assert.equal(f.head().stages?.lookup, undefined)
})

test("an agent protocol conflict propagates without delivering its fast fallback", async () => {
  const f = fixture(() => assert.fail("incompatible model must never be called"), [0.95, 0.5], {
    mode: "agent",
    tools: false,
  })
  await assert.rejects(f.run(), /native tool|protocol|tools/i)
  assert.deepEqual(selected(f.head()), [])
  assert.equal(f.slow.length, 0)
})

test("an undeclared lookup is an agent, and runs direct on a model without tools (#366)", async () => {
  const pick = (call: FakeCall) => submit(readStage(call), { deliver: ["card:b"] })
  const agent = fixture(pick, [0.95, 0.5], { mode: "undeclared" })
  assert.deepEqual(selected(await agent.run()), ["card:b"])
  assert.equal(agent.head().frozenPlan?.lookup, "agent")
  assert.ok(readStage(agent.slow[0]).tools.includes("lore_read"))

  const plain = fixture(pick, [0.95, 0.5], { mode: "undeclared", tools: false })
  assert.deepEqual(selected(await plain.run()), ["card:b"])
  assert.equal(plain.slow.length, 1)
  assert.equal(plain.head().frozenPlan?.lookup, "direct")
  assert.deepEqual(readStage(plain.slow[0]).tools, [])
})

test("the catalog's length follows the mode, with or without a sandbox (#366)", async () => {
  const lore = Array.from({ length: 240 }, (_, i) => ({ id: `e${i}`, summary: "s".repeat(100), text: "Body." }))
  const none = (call: FakeCall) => submit(readStage(call), { deliver: [] })
  const first = async (mode: ExecutionMode) => {
    const f = fixture(none, null, { lore, mode })
    await f.run()
    return JSON.stringify(f.slow[0].prompt)
  }
  assert.match(await first("direct"), /Available \(240, complete\)/)
  assert.match(await first("agent"), /240 entries available, too many to list/)

  const complete = (lookup?: ExecutionMode) => {
    const card = { ...chat, lore, theaters: [] }
    const seen = previewNarrate({
      facet: "card",
      card,
      cardId: card.id,
      ...(lookup && { execution: { lookup } }),
      rows: {},
      input: { text: "Ask." },
      connection: { prefill: true, tools: true, reasoningBack: true },
    })
    return "upstream" in seen && seen.upstream.lookup.complete
  }
  assert.equal(complete("direct"), true)
  assert.equal(complete(undefined), false)
})

test("a catalog beyond its display budget can still settle within the independent decision budget", async () => {
  const lore = Array.from({ length: 90 }, (_, i) => ({
    id: `entry${i}`,
    title: `Entry ${i}`,
    summary: "S".repeat(130),
    text: `Body ${i}`,
  }))
  const f = fixture(
    () => assert.fail("no slow lookup needed"),
    lore.map((_, i) => (i ? 0.05 : 0.95)),
    { lore },
  )
  assert.deepEqual(selected(await f.run()), ["card:entry0"])
  assert.equal(f.decisions(), 1)
  assert.equal(f.slow.length, 0)
})

test("a decision batch above 200 questions bypasses the decision service", async () => {
  const lore = Array.from({ length: 201 }, (_, i) => ({ id: `entry${i}`, title: `Entry ${i}`, text: `Body ${i}` }))
  const f = fixture(() => ({ text: JSON.stringify({ deliver: [] }) }), [0.95], { lore })
  assert.deepEqual(selected(await f.run()), [])
  assert.equal(f.decisions(), 0)
  assert.equal(f.slow.length, 1)
})
