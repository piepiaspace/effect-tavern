import { resolveAgents } from "../src/agents/index.ts"
// The pending node and the turn's lifecycle (#348): everything that settles what a turn did (its action through
// card.logic, the pure diverts, the knots, the plan) runs before any write, and a refusal leaves the log as it was;
// the node is then written pending, with its pre and frozen plan, before any model is asked; the run writes its final
// prose status on every way out; a story opened over a store turns what a run left pending into failed; and a failed
// node narrates again in place on the verdict it keeps, never rolled again, and on what its lookup landed when the node
// says its lookup settled.
import { laid } from "../support/perform.ts"
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Fiber, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { prose } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { standsFor } from "../src/pipeline/stages/background.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { makeSession, outcome, type Events, type Store, type Turn } from "../src/session.ts"
import { decodeStorybook } from "../src/storybook.ts"
import { actSeed } from "../src/turn-fold.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, full, recordingPlayer } from "./cards/index.ts"

/** A die: card.logic rolls it under the action's seed, and the roll is card.logic's alone. */
const die: Card = {
  ...chat,
  passages: [],
  state: {
    schema: {
      type: "object",
      properties: { roll: { type: "integer", "x-authority": "logic" } },
      required: ["roll"],
    },
    initial: { roll: 0 },
  },
  logic: `
    export function act(state, action, env) {
      return { state: { roll: Math.floor(env.random() * 1000000) }, events: ["rolled"] }
    }
  `,
}
const PROSE = "骰子落定，众人屏息。"
/** An upstream that answers 503, in the shape ai-sdk's `APICallError` carries it. */
const unavailable = () =>
  Object.assign(new Error("Service Unavailable"), {
    name: "AI_APICallError",
    statusCode: 503,
    url: "https://api.example.invalid/v1/chat/completions",
    responseBody: "{}",
    isRetryable: false,
  })

/** A store that keeps the last snapshot and every write, read back as a session reopens it. */
const memory = () => {
  const store = {
    saved: undefined as Log.Snapshot<Turn> | undefined,
    writes: [] as Log.Change<Turn>[],
    read: () => store.saved,
    write: (change: Log.Change<Turn>, log: Log.Log<Turn>) => {
      store.writes.push(change)
      store.saved = Log.snapshot(log)
    },
  }
  return store satisfies Store
}
const runDrain = (events: Events) => Stream.runDrain(events)
const said = (call: FakeCall) => call.prompt.map(fakeText).join("\n")
const stored = (store: ReturnType<typeof memory>, id: number) => store.saved?.nodes.find((t) => t.id === id)

it.effect("knots that disagree refuse the turn before any write: no node, no call, the log byte for byte", () =>
  Effect.gen(function* () {
    const split = decodeStorybook({
      knots: [
        { id: "quiet", kind: "start", title: "Quiet", brief: "q", pipeline: { narrate: false } },
        { id: "loud", kind: "start", title: "Loud", brief: "l", pipeline: { narrate: true } },
        { id: "end", kind: "end", title: "End", brief: "e" },
      ],
    })
    const store = memory()
    const asked: FakeCall[] = []
    const S = makeSession({
      card: { ...die, storybook: split },
      rows: () => plain,
      model: () => fake((o) => (asked.push(o), defaultAnswer(readStage(o)))),
      preparePure: bunPreparePure,
      store,
    })
    laid(S, { text: "The table." })
    const before = JSON.stringify(store.saved)
    const writes = store.writes.length
    const exit = yield* Effect.exit(
      runDrain(S.perform({ kind: "advance", input: { text: "Roll." }, action: { type: "roll" } })),
    )
    assert.ok(Exit.isFailure(exit))
    assert.match(String(Cause.squash(exit.cause)), /loud.*quiet|quiet.*loud/)
    assert.deepEqual([JSON.stringify(store.saved), store.writes.length, asked.length], [before, writes, 0])
    assert.equal(JSON.stringify(Log.snapshot(S.log)), before)
  }),
)

it.effect("the node is stored pending, under the seed its id gives, before any model is asked", () =>
  Effect.gen(function* () {
    const store = memory()
    let seen: Turn | undefined
    const S = makeSession({
      card: die,
      rows: () => plain,
      model: () =>
        fake((o) => {
          seen ??= store.saved?.nodes.at(-1)
          return readStage(o).phase === "narrate" ? { text: PROSE } : defaultAnswer(readStage(o))
        }),
      preparePure: bunPreparePure,
      store,
    })
    const root = laid(S, { text: "The table." }).node!
    const t = yield* outcome(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Roll." }, action: { type: "roll" } }),
    )
    assert.ok(seen, "a model was asked")
    assert.deepEqual(
      [seen.id, seen.proseStatus, seen.reply, seen.pre?.act?.seed, seen.frozenPlan?.narrate],
      [t.id, "pending", [], actSeed(t.id, 1), "direct"],
    )
    assert.deepEqual([t.proseStatus, t.pre], ["generated", seen.pre])
    // a plan that narrates nothing is written `omitted` from its first write
    const writes = store.writes.length
    const quiet = yield* outcome(
      S.perform({ kind: "advance", parent: t.id, action: { type: "roll" }, stages: { narrate: false } }),
    )
    assert.deepEqual([...new Set(store.writes.slice(writes).map((c) => c.node?.proseStatus))], ["omitted"])
    assert.equal(quiet.pre?.act?.seed, actSeed(quiet.id, 1))
  }),
)

it.effect("a run stopped before its node is written writes nothing", () =>
  Effect.gen(function* () {
    const store = memory()
    const S = makeSession({
      card: die,
      rows: () => plain,
      model: () => fake(() => assert.fail("a model was asked")),
      preparePure: bunPreparePure,
      store,
    })
    laid(S, { text: "The table." })
    const before = JSON.stringify(store.saved)
    const { signal, send } = makeSignal()
    send({ kind: "stop" })
    yield* runDrain(S.perform({ kind: "advance", input: { text: "Roll." }, action: { type: "roll" } }, signal))
    assert.equal(JSON.stringify(store.saved), before)
  }),
)

/** The wuxia card, its lore offered on every turn: each turn looks it up before it narrates. */
const looked: Card = { ...full, lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)) }
/** A model held at its lookup until `open`; the narration fails while `failing`. */
const heldAtLookup = () => {
  const entered = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  let lookups = 0
  const model = fake(async (o) => {
    const d = readStage(o)
    if (d.phase === "lookup") {
      lookups++
      entered.resolve()
      await opened.promise
    }
    return d.phase === "narrate" ? { text: PROSE } : defaultAnswer(d, { options: [] })
  })
  return { model, entered: entered.promise, open: () => opened.resolve(), lookups: () => lookups }
}

it.effect("a run stopped or cut during its lookup leaves its node stopped or failed, never pending", () =>
  Effect.forEach(
    ["stop", "interrupt"] as const,
    Effect.fnUntraced(function* (end) {
      const held = heldAtLookup()
      const S = makeSession({ card: looked, rows: () => recordingPlayer, model: () => held.model })
      const root = laid(S, looked.greetings[0]).node!
      const { signal, send } = makeSignal()
      const fiber = yield* Effect.forkChild(
        runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } }, signal)),
      )
      yield* Effect.promise(() => held.entered)
      const id = S.log.head!
      assert.equal(S.log.nodes.get(id)!.proseStatus, "pending")
      if (end === "stop") send({ kind: "stop" })
      else yield* Fiber.interrupt(fiber)
      yield* Fiber.await(fiber)
      held.open()
      const t = S.log.nodes.get(id)!
      assert.deepEqual([t.proseStatus, t.reply], [end === "stop" ? "stopped" : "failed", []], end)
    }),
    { discard: true },
  ),
)

/** The die over a store, its narration answering 503 while `state.down`. */
const flaky = (store = memory()) => {
  const state = { down: true, narrations: 0 }
  const S = makeSession({
    card: die,
    rows: () => plain,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase !== "narrate") return defaultAnswer(d)
        state.narrations++
        if (state.down) throw unavailable()
        return { text: PROSE }
      }),
    preparePure: bunPreparePure,
    store,
  })
  return { S, state, store }
}

it.effect(
  "a 503 after the act leaves the node failed with its verdict; narrating again writes prose on it, unrolled",
  () =>
    Effect.gen(function* () {
      const { S, state, store } = flaky()
      const root = laid(S, { text: "The table." }).node!
      const exit = yield* Effect.exit(
        runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "Roll." }, action: { type: "roll" } })),
      )
      assert.ok(Exit.isFailure(exit))
      const failed = S.log.nodes.get(S.log.head!)!
      assert.deepEqual([failed.parent, failed.proseStatus, failed.reply], [root.id, "failed", []])
      assert.equal(failed.stages?.narrate?.status, "failed")
      assert.equal(failed.stages?.narrate?.status === "failed" && failed.stages.narrate.code, "upstream")
      const verdict = JSON.stringify([failed.pre, failed.actCount, failed.frozenPlan, S.node(failed.id).state])
      assert.deepEqual(stored(store, failed.id)?.proseStatus, "failed")

      state.down = false
      const t = yield* outcome(S.perform({ kind: "runStage", node: failed.id, stage: "narrate" }))
      assert.deepEqual([t.id, t.proseStatus, prose(t), S.log.nodes.size], [failed.id, "generated", PROSE, 2])
      assert.equal(JSON.stringify([t.pre, t.actCount, t.frozenPlan, S.node(t.id).state]), verdict)
      assert.equal(t.stages?.narrate, undefined)
      // the stages after the prose follow it: the record ran on the retried prose
      assert.equal(t.stages?.record?.status, "committed")
      assert.equal(state.narrations, 2)
      // a node with its prose narrates again no more: a reword is a version beside it
      const again = yield* Effect.exit(runDrain(S.perform({ kind: "runStage", node: t.id, stage: "narrate" })))
      assert.ok(Exit.isFailure(again))
    }),
)

it.effect("a node stopped before any prose narrates again in place, on the input it keeps", () =>
  Effect.gen(function* () {
    const held = heldAtLookup()
    const S = makeSession({ card: looked, rows: () => recordingPlayer, model: () => held.model })
    const root = laid(S, looked.greetings[0]).node!
    const { signal, send } = makeSignal()
    const fiber = yield* Effect.forkChild(
      runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } }, signal)),
    )
    yield* Effect.promise(() => held.entered)
    send({ kind: "stop" })
    yield* Fiber.await(fiber)
    held.open()
    const id = S.log.head!
    assert.equal(S.log.nodes.get(id)!.proseStatus, "stopped")
    const t = yield* outcome(S.perform({ kind: "runStage", node: id, stage: "narrate" }))
    assert.deepEqual([t.id, t.proseStatus, prose(t)], [id, "generated", PROSE])
    assert.equal(t.input.text, "我拔剑。")
  }),
)

it.effect(
  "a narration that fails after its lookup keeps what the lookup landed; the retry narrates from it, no call",
  () =>
    Effect.gen(function* () {
      let mode: "direct" | "agent" = "direct"
      const state = { down: true, lookups: 0, narrated: [] as string[] }
      const model = fake((o) => {
        const d = readStage(o)
        if (d.phase === "lookup") state.lookups++
        if (d.phase !== "narrate") return defaultAnswer(d, { options: [] })
        if (state.down) throw unavailable()
        state.narrated.push(said(o))
        if (o.tools?.some((t) => t.name === "deliver"))
          return { text: "", toolCalls: [{ name: "deliver", input: { text: "Rewritten." } }] }
        return { text: PROSE }
      })
      const S = makeSession({
        card: looked,
        rows: () => recordingPlayer,
        model: () => model,
        agents: () => resolveAgents({ "builtin:narrator": { packs: { narrate: mode === "agent" } } }),
      })
      const root = laid(S, looked.greetings[0]).node!
      const exit = yield* Effect.exit(
        runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } })),
      )
      assert.ok(Exit.isFailure(exit))
      const failed = S.log.nodes.get(S.log.head!)!
      assert.deepEqual([failed.proseStatus, failed.stages?.lookup], ["failed", { status: "committed" }])
      assert.ok(failed.deliveries.length, "the lookup delivered what the turn reads")
      const snapshot = JSON.stringify([failed.deliveries, failed.read, failed.recalledNotes, failed.stages?.lookup])
      const lookups = state.lookups
      assert.ok(lookups > 0)
      mode = "agent"

      state.down = false
      const t = yield* outcome(S.perform({ kind: "runStage", node: failed.id, stage: "narrate" }))
      assert.deepEqual([t.id, t.proseStatus, prose(t), state.lookups], [failed.id, "generated", PROSE, lookups])
      assert.equal(JSON.stringify([t.deliveries, t.read, t.recalledNotes, t.stages?.lookup]), snapshot)
      // and the narrator read what was delivered
      assert.match(state.narrated[0], new RegExp(failed.deliveries[0].title))
      assert.equal(t.frozenPlan?.narrate, "direct")
      const sibling = yield* outcome(S.perform({ kind: "reword", node: t.id }))
      assert.deepEqual([sibling.frozenPlan?.narrate, prose(sibling), state.lookups], ["agent", "Rewritten.", lookups])
      assert.deepEqual(
        [sibling.pre, sibling.deliveries, sibling.read, sibling.recalledNotes],
        [t.pre, t.deliveries, t.read, t.recalledNotes],
      )
    }),
)

it.effect("a story opened over a store turns every pending node failed, in one write, before anything else", () =>
  Effect.gen(function* () {
    const store = memory()
    const held = heldAtLookup()
    const S = makeSession({ card: looked, rows: () => recordingPlayer, model: () => held.model, store })
    const root = laid(S, looked.greetings[0]).node!
    // the process dies at the lookup: the run's fiber never ends, and its node stays pending in the store
    yield* Effect.forkDetach(runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } })))
    yield* Effect.promise(() => held.entered)
    const id = S.log.head!
    assert.equal(stored(store, id)?.proseStatus, "pending")
    const writes = store.writes.length
    const reopened = makeSession({ card: looked, rows: () => recordingPlayer, model: () => held.model, store })
    assert.deepEqual(
      store.writes.slice(writes).map((c) => c.nodes?.map((t) => [t.id, t.proseStatus])),
      [[[id, "failed"]]],
    )
    assert.deepEqual([reopened.log.nodes.get(id)!.proseStatus, stored(store, id)?.proseStatus], ["failed", "failed"])
    // its lookup never settled, and the node says so: the retry looks up once, keeps it, and narrates
    assert.equal(reopened.log.nodes.get(id)!.stages?.lookup, undefined)
    held.open()
    const lookups = held.lookups()
    const t = yield* outcome(reopened.perform({ kind: "runStage", node: id, stage: "narrate" }))
    assert.deepEqual([t.proseStatus, prose(t), t.stages?.lookup], ["generated", PROSE, { status: "committed" }])
    assert.equal(held.lookups(), lookups + 1)
    assert.deepEqual(stored(store, id)?.stages?.lookup, { status: "committed" })
  }),
)

it.effect("a failed node with turns after it refuses to narrate in place; advancing from it is open", () =>
  Effect.gen(function* () {
    const { S, state } = flaky()
    laid(S, { text: "The table." })
    yield* Effect.exit(runDrain(S.perform({ kind: "advance", input: { text: "Roll." }, action: { type: "roll" } })))
    const failed = S.log.head!
    state.down = false
    const next = yield* outcome(S.perform({ kind: "advance", parent: failed, input: { text: "Again." } }))
    assert.equal(next.parent, failed)
    const exit = yield* Effect.exit(runDrain(S.perform({ kind: "runStage", node: failed, stage: "narrate" })))
    assert.ok(Exit.isFailure(exit))
    assert.match(String(Cause.squash(exit.cause)), /turns follow it/)
    assert.equal(S.log.nodes.get(failed)!.proseStatus, "failed")
  }),
)

it.effect("background passes stand on a node with its final prose status and something to read", () =>
  Effect.gen(function* () {
    // the greeting alone is past the dream's threshold, so what a node adds decides whether a dream starts on it
    const LONG = "雾港的夜里，她数着出口。".repeat(1400)
    const S = makeSession({
      card: die,
      rows: () => plain,
      model: () => fake((o) => (readStage(o).phase === "narrate" ? { text: PROSE } : defaultAnswer(readStage(o)))),
      preparePure: bunPreparePure,
    })
    const root = laid(S, { text: LONG }).node!
    // a purely internal step: an act with nothing to tell, no prose, no facts
    const step = yield* outcome(
      S.perform({ kind: "advance", parent: root.id, action: { type: "roll" }, stages: { narrate: false } }),
    )
    assert.equal(step.proseStatus, "omitted")
    assert.deepEqual([S.prepareMotifs(step.id, () => true), S.prepareDream(step.id)], [undefined, undefined])
    // the same step with the facts it established: a scene the dream can read
    const told = yield* outcome(
      S.perform({
        kind: "advance",
        parent: root.id,
        action: { type: "roll" },
        facts: "The die shows six.",
        stages: { narrate: false },
      }),
    )
    assert.ok(S.prepareDream(told.id))
    // the predicate itself: never on a pending node, whatever it holds
    const node = S.log.nodes.get(told.id)!
    assert.deepEqual(
      [standsFor.transcript(node), standsFor.transcript({ ...node, proseStatus: "pending" })],
      [true, false],
    )
    assert.deepEqual(
      [
        standsFor.motifs({ ...node, reply: [{ type: "text", text: PROSE }], proseStatus: "pending" }),
        standsFor.motifs(node),
      ],
      [false, false],
    )
  }),
)
