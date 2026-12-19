// A view's previewAct inside a story (session-act.ts): the story's own session runs the move with the card it already
// compiled, on the head's state, under the seed the move would draw if made now, and writes nothing. What it shows is
// what the move then lands: on an empty story as the first turn's action, on a later turn as an act in place.
import { committed } from "../support/perform.ts"
import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { ProductId } from "../src/ids.ts"
import { makeSession } from "../src/session.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const model = fake(async (o) => {
  const d = readStage(o)
  return d.phase === "narrate" ? { text: "骰子落定。" } : defaultAnswer(d, {})
})

const dice: Card = {
  ...chat,
  passages: [],
  state: {
    schema: {
      type: "object",
      properties: { roll: { type: "integer", "x-authority": "logic" }, hidden: { type: "integer", "x-hidden": true } },
      required: ["roll", "hidden"],
    },
    initial: { roll: 0, hidden: 4 },
  },
  logic: `
    export function act(state, action, { random }) {
      return { state: { ...state, roll: state.hidden + 1 + Math.floor(random() * 6) }, events: ["rolled"], narrative: [action.type] }
    }
    export function derive(state) { return { high: state.roll > 6 } }
  `,
  views: [{ id: ProductId.make("table"), surface: "stage", mountOnEmpty: true, html: "<div></div>" }],
}

it.effect("the story's previewAct is what the move then lands, and nothing is written", () =>
  Effect.gen(function* () {
    const S = makeSession({ card: dice, rows: () => plain, model: () => model, preparePure: bunPreparePure })

    // an empty story: the first turn's action, on the starting state (its hidden field included)
    const first = S.previewAct({ type: "throw" })
    assert.equal(S.log.head, null)
    assert.equal(S.log.nodes.size, 0, "nothing written")
    yield* Stream.runDrain(S.perform({ kind: "advance", input: { text: "掷。" }, action: { type: "throw" } }))
    const root = S.log.head!
    assert.deepEqual(S.node(root).state, first.state, "the first turn lands what it showed")
    assert.deepEqual(first.derived, { high: (first.state as { roll: number }).roll > 6 })
    assert.deepEqual([first.events, first.narrative], [["rolled"], ["throw"]])

    // a later turn: the act in place, under the head's next seed
    const revision = S.revision()
    const again = S.previewAct({ type: "again" })
    assert.equal(S.revision(), revision, "a read: the story stands where it stood")
    committed(S.perform({ kind: "act", node: root, action: { type: "again" } }))
    assert.deepEqual(S.node(root).state, again.state, "the act lands what it showed")

    // on a state and under a seed of the view's own
    const mine = S.previewAct({ type: "again" }, { state: { roll: 0, hidden: 0 }, seed: again.seed })
    assert.equal(mine.seed, again.seed)
    assert.equal((mine.state as { hidden: number }).hidden, 0)
    assert.deepEqual(mine.patches, [{ op: "replace", path: "/roll", value: (mine.state as { roll: number }).roll }])
  }),
)

it("a card with no act has none to preview", () => {
  const S = makeSession({
    card: { ...dice, logic: undefined },
    rows: () => plain,
    model: () => model,
    preparePure: bunPreparePure,
  })
  assert.throws(() => S.previewAct({ type: "throw" }), /card\.logic\.act is not declared/)
})
