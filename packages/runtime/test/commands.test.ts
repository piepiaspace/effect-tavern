// Every player action is one SessionCommand, and a turn freezes its plan once pre-logic and the pure diverts have
// settled (#348): the plan gates every call, a turn without prose lands as a node, and the plan streams back.
import { committed, laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { windowBudget } from "../src/budget.ts"
import { fake, fakeDecision, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import { prose } from "../src/journal.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { decodeStorybook } from "../src/storybook.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

/** A board: card.logic moves the piece and rolls a die; the explore chapter writes no prose, the boss chapter does. */
const board: Card = {
  ...chat,
  state: {
    schema: {
      type: "object",
      properties: {
        tile: { type: "string", "x-authority": "logic" },
        roll: { type: "integer", "x-authority": "logic" },
      },
      required: ["tile", "roll"],
    },
    initial: { tile: "gate", roll: 0 },
  },
  logic:
    "export function act(state, action) { return { state: { tile: action.payload.to, roll: Math.floor(Math.random() * 1000000) } } }",
}
const chapters = decodeStorybook({
  knots: [
    {
      id: "explore",
      kind: "start",
      title: "Explore",
      brief: "Walk the map.",
      pipeline: { narrate: false },
      diverts: [{ to: "boss", when: { path: "/tile", is: "boss" } }],
    },
    { id: "boss", kind: "end", title: "Boss", brief: "The boss wakes.", pipeline: { narrate: true } },
  ],
})

/** The board's state, as card.logic writes it. */
const pieceOf = (state: unknown) => state as { tile: string; roll: number }
const scripted = (seen: FakeCall[] = []) =>
  fake((o) => {
    seen.push(o)
    return defaultAnswer(readStage(o), { aside: "an aside" })
  })
const played = async (events: Stream.Stream<Event, unknown>) => {
  const seen: Event[] = []
  const node = await Effect.runPromise(outcome(events.pipe(Stream.tap((e) => Effect.sync(() => void seen.push(e))))))
  const plan = seen.find((e): e is Extract<Event, { kind: "plan" }> => e.kind === "plan")?.plan
  const calls = seen.filter((e): e is Extract<Event, { kind: "call" }> => e.kind === "call")
  return { node, plan, calls, phases: calls.map((c) => c.phase) }
}
const refused = async (events: Stream.Stream<Event, unknown>) => {
  const exit = await Effect.runPromiseExit(outcome(events))
  assert.ok(Exit.isFailure(exit), "expected a refusal")
  return String(Cause.squash(exit.cause))
}

test("a move onto the boss tile writes the boss scene in the same turn; the moves before it land without prose", async () => {
  const S = makeSession({
    card: { ...board, storybook: chapters },
    rows: () => plain,
    model: () => scripted(),
    preparePure: bunPreparePure,
  })
  const root = laid(S, { text: "At the gate." }).node!
  const walk = await played(S.perform({ kind: "advance", action: { type: "move", payload: { to: "field" } } }))
  assert.deepEqual([walk.plan?.stages.narrate, walk.plan?.from.narrate], ["off", "knot"])
  // the plan a line at the head would run, before its pre moves anything: the chapter's, and what it leaves unmet
  const ahead = S.standing(plain, undefined, windowBudget()).plan
  assert.ok("stages" in ahead)
  assert.deepEqual(
    [ahead.from.narrate, ahead.from.lookup, ahead.from.record, ahead.stages.record, ahead.from.offstage],
    ["knot", "unasked", "unmet", "off", "default"],
  )
  assert.ok(!walk.phases.includes("narrate") && !walk.phases.includes("lookup"))
  assert.deepEqual(
    [prose(walk.node), walk.node.input, pieceOf(S.node(walk.node.id).state).tile],
    ["", { text: "" }, "field"],
  )

  const boss = await played(S.perform({ kind: "advance", action: { type: "move", payload: { to: "boss" } } }))
  assert.deepEqual([boss.plan?.stages.narrate, boss.plan?.from.narrate], ["direct", "knot"])
  assert.deepEqual(
    S.standing(plain, undefined, windowBudget()).plan,
    boss.plan,
    "at the boss's node a line would run the plan the boss turn froze",
  )
  const { plan: clamped, pipeline } = S.standing(plain, { narrate: false }, windowBudget())
  assert.equal(pipeline?.narrate, "direct", "the card view retains the active knot baseline under a story override")
  assert.ok("stages" in clamped)
  assert.deepEqual([clamped.stages.narrate, clamped.from.narrate], ["off", "story"], "the policy given clamps it")
  assert.ok(boss.phases.includes("narrate"))
  assert.notEqual(prose(boss.node), "")
  assert.equal(boss.node.parent, walk.node.id)

  // a turn without prose is a node like any other: the player takes it back
  committed(S.perform({ kind: "drop", node: walk.node.id }))
  assert.equal(S.log.head, root.id)
  assert.equal(pieceOf(S.node(root.id).state).tile, "gate")
})

test("knots active together that disagree on a stage refuse the turn before any node exists", async () => {
  const split = decodeStorybook({
    knots: [
      {
        id: "quiet",
        kind: "start",
        title: "Quiet",
        brief: "q",
        pipeline: { narrate: false },
        diverts: [{ to: "end", cue: "the night ends" }],
      },
      {
        id: "loud",
        kind: "start",
        title: "Loud",
        brief: "l",
        pipeline: { narrate: true },
        diverts: [{ to: "end", cue: "the night ends" }],
      },
      { id: "end", kind: "end", title: "End", brief: "e" },
    ],
  })
  const S = makeSession({ card: { ...chat, storybook: split }, rows: () => plain, model: () => scripted() })
  laid(S, { text: "Opening." })
  const size = S.log.nodes.size
  assert.match(await refused(S.perform({ kind: "advance", input: { text: "Look." } })), /loud.*quiet|quiet.*loud/)
  assert.equal(S.log.nodes.size, size)
  assert.deepEqual(
    S.standing(plain, undefined, windowBudget()).plan,
    { conflict: { stage: "narrate", left: "loud", right: "quiet" } },
    "the head's plan names them",
  )
})

test("with the story's policy closing every stage, no model is asked, in the turn or after it", async () => {
  const closed = {
    lookup: false,
    narrate: false,
    polish: false,
    record: false,
    theater: false,
    offstage: false,
    dream: false,
  } as const
  const S = makeSession({
    card: { ...board, theaters: [{ id: ProductId.make("aside"), text: "aside", on: true }] },
    rows: () => plain,
    model: (phase) => fake(() => assert.fail(`${phase} asked its model`)),
    decision: () => fakeDecision(() => assert.fail("the decision model was asked")),
    preparePure: bunPreparePure,
    storyPolicy: () => closed,
  })
  laid(S, { text: "At the gate." })
  const t = await played(
    S.perform({ kind: "advance", input: { text: "Hello." }, action: { type: "move", payload: { to: "field" } } }),
  )
  assert.deepEqual(t.calls, [])
  assert.deepEqual(t.plan?.stages, {
    lookup: "off",
    narrate: "off",
    polish: "off",
    record: "off",
    theater: "off",
    offstage: false,
    dream: "off",
  })
  assert.equal(prose(t.node), "")
  assert.equal(pieceOf(S.node(t.node.id).state).tile, "field")
  assert.equal(
    S.prepareMotifs(t.node.id, () => true),
    undefined,
  )
  assert.equal(S.prepareDream(t.node.id), undefined)
})

test("a stage the story closes is not run, though the card and the command ask for it", async () => {
  const seen: FakeCall[] = []
  const S = makeSession({
    card: { ...chat, pipeline: { record: "direct", polish: "direct" } },
    rows: () => plain,
    model: () => scripted(seen),
    storyPolicy: () => ({ record: false, polish: false }),
  })
  laid(S, { text: "Opening." })
  const t = await played(
    S.perform({ kind: "advance", input: { text: "Wait." }, stages: { record: "direct", polish: "direct" } }),
  )
  assert.deepEqual(
    [t.plan?.stages.record, t.plan?.from.record, t.plan?.stages.polish, t.plan?.from.polish],
    ["off", "story", "off", "story"],
  )
  assert.ok(t.phases.includes("narrate"))
  assert.ok(!t.phases.includes("record") && !t.phases.includes("polish"))
  assert.ok(!seen.some((o) => ["record", "polish"].includes(readStage(o).phase)))
})

test("facts go to record as the established scene; the player's line never does", async () => {
  const seen: FakeCall[] = []
  const S = makeSession({ card: board, rows: () => plain, model: () => scripted(seen), preparePure: bunPreparePure })
  laid(S, { text: "At the gate." })
  const t = await played(
    S.perform({
      kind: "advance",
      input: { text: "I pick the lock." },
      facts: "The lock holds.",
      stages: { narrate: false },
    }),
  )
  assert.equal(t.plan?.from.narrate, "command")
  const recorded = seen.filter((o) => readStage(o).phase === "record").map((o) => o.prompt.map(fakeText).join("\n"))
  assert.ok(recorded.length > 0)
  assert.ok(recorded.every((p) => p.includes("The lock holds.") && !p.includes("I pick the lock.")))
  assert.equal(prose(t.node), "")
})

test("an edit keeps the player's own words unpolished, though the story forces polish on", async () => {
  const S = makeSession({
    card: chat,
    rows: () => plain,
    model: () => scripted(),
    storyPolicy: () => ({ polish: "direct" }),
  })
  laid(S, { text: "Opening." })
  const first = await played(S.perform({ kind: "advance", input: { text: "Wait." } }))
  const edited = await played(S.perform({ kind: "edit", node: first.node.id, text: "My own words, as I wrote them." }))
  assert.equal(prose(edited.node), "My own words, as I wrote them.")
  assert.ok(!edited.phases.includes("polish") && !edited.phases.includes("narrate"))
  assert.equal(edited.plan?.stages.polish, "off")
})

test("reword keeps the move the turn made; swipe makes it again", async () => {
  const S = makeSession({ card: board, rows: () => plain, model: () => scripted(), preparePure: bunPreparePure })
  laid(S, { text: "At the gate." })
  const roll = (id: Parameters<typeof S.node>[0]) => pieceOf(S.node(id).state).roll
  const t = await played(
    S.perform({ kind: "advance", input: { text: "I roll." }, action: { type: "move", payload: { to: "field" } } }),
  )
  const reworded = await played(S.perform({ kind: "reword", node: t.node.id }))
  const swiped = await played(S.perform({ kind: "swipe", node: t.node.id }))
  assert.equal(roll(reworded.node.id), roll(t.node.id))
  assert.notEqual(roll(swiped.node.id), roll(t.node.id))
  assert.equal(pieceOf(S.node(swiped.node.id).state).tile, "field")
})

test("a failing record never takes the theaters down with it (#346)", async () => {
  const S = makeSession({
    card: { ...board, theaters: [{ id: ProductId.make("aside"), text: "aside", on: true }] },
    rows: () => plain,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        return d.schemas && "state" in d.schemas ? { text: "not json" } : defaultAnswer(d, { aside: "an aside" })
      }),
    preparePure: bunPreparePure,
  })
  laid(S, { text: "At the gate." })
  const t = await played(S.perform({ kind: "advance", input: { text: "Look." } }))
  assert.equal(t.node.stages?.record?.status, "failed")
  assert.equal(t.node.theaters.aside, "an aside")
})

test("a turn needs something to happen", async () => {
  const S = makeSession({ card: chat, rows: () => plain, model: () => scripted() })
  laid(S, { text: "Opening." })
  assert.match(
    await refused(S.perform({ kind: "advance", input: { text: "  " } })),
    /a turn needs input, an action, facts or prose/,
  )
})
