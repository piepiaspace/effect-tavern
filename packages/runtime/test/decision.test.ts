import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { fakeDecision } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { makeSession } from "../src/session.ts"
import { makeBlockedBackoff } from "../src/pipeline/backoff.ts"
import { callsFor } from "../src/pipeline/calls.ts"
import { emitting } from "../src/pipeline/events.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { chat } from "./cards/index.ts"

test("a Decision request prepared before Stop refuses to send when executed afterwards", async () => {
  const halt = makeSignal()
  let sent = 0
  const models = {
    model: () => assert.fail("unexpected language model"),
    decision: () =>
      fakeDecision(() => {
        sent++
        return { reply: { type: "boolean", probability: 1 } }
      }, "llm"),
  }
  const calls = callsFor(models, makeBlockedBackoff())
  const run = emitting(
    (emit) =>
      Effect.gen(function* () {
        const decision = yield* calls.resolveDecision("lookup", emit)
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
    const root = laid(session, { text: "Opening." }).node!
    const events = await Effect.runPromise(
      Stream.runCollect(session.perform({ kind: "advance", parent: root.id, input: { text: "gate" } }, halt.signal)),
    )
    assert.equal(sent, stopAt === "open" ? 0 : 1)
    assert.ok(events.filter((e) => e.kind === "stage" && e.phase === "lookup").length <= 1)
    const calls = events.filter((e) => e.kind === "call")
    assert.ok(calls.every((c) => c.via === "decision" && !c.fault))
    if (stopAt === "open") assert.equal(calls.length, 0)
    // the turn's node was written before its lookup: the Stop leaves it stopped, with no prose and nothing pending
    const node = session.log.nodes.get(session.log.head!)!
    assert.deepEqual([session.log.nodes.size, node.proseStatus, node.reply], [2, "stopped", []])
  }
})
