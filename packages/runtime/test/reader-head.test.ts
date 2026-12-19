// Where a card's views read the story on the reader's head (session.ts `toTimeline`): the head's state, and while a run
// has written the next turn pending, the state of the turn the reader still stands on, its parent, so a view that
// reloads mid-run reads where the story stands, never an empty state.
import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import { Effect, Fiber, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import { makeSession } from "../src/session.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const counter: Card = {
  ...chat,
  passages: [],
  state: {
    schema: { type: "object", properties: { day: { type: "integer", "x-authority": "logic" } }, required: ["day"] },
    initial: { day: 0 },
  },
  logic: `
    export function act(state, action) { return { state: { day: state.day + 1 } } }
    export function derive(state) { return { label: "day " + state.day } }
  `,
  views: [{ id: ProductId.make("road"), surface: "stage", html: "<div></div>" }],
}

it.effect("a pending head leaves the state its views read on the turn the reader stands on", () =>
  Effect.gen(function* () {
    const entered = Promise.withResolvers<void>()
    const opened = Promise.withResolvers<void>()
    let held = false
    const model = fake(async (o) => {
      const d = readStage(o)
      if (d.phase === "narrate" && held) {
        entered.resolve()
        await opened.promise
      }
      return d.phase === "narrate" ? { text: "路上。" } : defaultAnswer(d, {})
    })
    const S = makeSession({ card: counter, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const go = () => Stream.runDrain(S.perform({ kind: "advance", input: { text: "走。" }, action: { type: "walk" } }))
    yield* go()
    const first = S.log.head!
    assert.deepEqual(S.timelineNode(first).state, { day: 1 })
    held = true
    const fiber = yield* Effect.forkChild(go())
    yield* Effect.promise(() => entered.promise)
    const pending = S.log.head!
    assert.equal(S.log.nodes.get(pending)!.proseStatus, "pending")
    const nodes = new Map(S.timeline().nodes.map((n) => [n.id, n]))
    // the reader stands on the first turn until the second lands: its state and derived are there to read
    assert.deepEqual(nodes.get(first)!.state, { day: 1 })
    assert.deepEqual(nodes.get(first)!.derived, { label: "day 1" })
    assert.deepEqual(S.timelineNode(first).state, { day: 1 })
    opened.resolve()
    yield* Fiber.await(fiber)
    const landed = new Map(S.timeline().nodes.map((n) => [n.id, n]))
    assert.deepEqual(landed.get(pending)!.state, { day: 2 })
    assert.equal(landed.get(first)!.state, undefined, "landed, the head is where the views read")
  }),
)
