// The world's operations explain themselves: a refusal names the field it is about, and world.story says of every knot
// how it stands and why, as prompt.narrate's `omitted` does of a left-out fragment. The lantern stall of chat 73: the
// second act is entered on a sale's event and stays until the stall closes at step 3, which only it diverts to.
import { it } from "@effect/vitest"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { worldActOp, worldHoldsOp, worldPatchOp, worldStoryOp } from "../src/capabilities/world-ops.ts"
import { CodeSandbox } from "../src/capabilities/env.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { compileState } from "../src/state.ts"
import type { StorybookSpec } from "../src/storybook.ts"

const stateSpec = {
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["灯", "铜钱", "步数", "摊"],
    properties: {
      灯: { type: "string", enum: ["未点", "点亮"] },
      铜钱: { type: "integer", minimum: 0, maximum: 9, "x-label": "铜钱" },
      步数: { type: "integer", minimum: 0, maximum: 3, "x-label": "步数" },
      摊: { type: "object", additionalProperties: false, properties: { 布: { type: "string", enum: ["红", "蓝"] } } },
    },
  },
  initial: { 灯: "未点", 铜钱: 3, 步数: 0, 摊: {} },
}
const storybook: StorybookSpec = {
  knots: [
    {
      id: "开摊",
      kind: "start",
      title: "开摊",
      brief: "灯摊刚摆开。",
      diverts: [{ to: "成交", when: { event: "成交" } }],
    },
    {
      id: "成交",
      kind: "beat",
      title: "第一笔买卖",
      brief: "木匣第一次打开。",
      when: { path: "灯", is: "点亮" },
      diverts: [{ to: "收摊", when: { path: "步数", op: "gte", value: 3 } }],
    },
    { id: "收摊", kind: "end", title: "收摊", brief: "灯一盏盏熄了。" },
  ],
}
const at = (patch: object) => ({ ...stateSpec.initial, ...patch })

it.effect("a refusal names the field: a player's edit, a nested value, the state given", () =>
  Effect.gen(function* () {
    const over = yield* Effect.flip(
      worldPatchOp.run(
        { stateSpec, state: at({}), patches: [{ op: "replace", path: "/铜钱", value: 20 }] },
        IN_PROCESS,
      ),
    )
    assert.equal(over.message, "/铜钱: Expected a value less than or equal to 9")
    const nested = yield* Effect.flip(
      worldPatchOp.run(
        { stateSpec, state: at({}), patches: [{ op: "replace", path: "/摊", value: { 布: "绿" } }] },
        IN_PROCESS,
      ),
    )
    assert.equal(nested.message, '/摊/布: Expected "红" | "蓝"')
    const given = yield* Effect.flip(
      worldHoldsOp.run({ stateSpec, state: at({ 步数: 7 }), when: { path: "步数", op: "gte", value: 3 } }, IN_PROCESS),
    )
    assert.equal(given.message, "state /步数: Expected a value less than or equal to 3")
    const extra = yield* Effect.flip(
      worldHoldsOp.run({ stateSpec, state: at({ 灯芯: 1 }), when: { path: "步数", op: "gte", value: 3 } }, IN_PROCESS),
    )
    assert.equal(extra.message, "state /灯芯: not a field of the state's shape")
    assert.throws(() => compileState({ ...stateSpec, initial: at({ 铜钱: -1 }) }), {
      message: "initial /铜钱: Expected a value greater than or equal to 0",
    })
  }),
)

it.effect("world.story says how each knot stands, and reads each when with the values it read", () =>
  Effect.gen(function* () {
    const story = (input: object) => worldStoryOp.run({ stateSpec, storybook, ...input }, IN_PROCESS)

    // no activeKnots: the start knot; the last act is not reached however far the steps go, for no knot leads there
    const opening = yield* story({ state: at({ 步数: 3 }) })
    assert.deepEqual(opening.activeKnots, ["开摊"])
    const [start, sale, close] = opening.knots
    assert.deepEqual([start.standing, sale.standing, close.standing], ["start", "unreached", "unreached"])
    assert.deepEqual(start.diverts, [
      {
        to: "成交",
        fired: false,
        whenText: "on 成交",
        whenResult: false,
        whenDetails: [{ path: "when", label: "成交", expr: "on 成交", passed: false, actual: false }],
      },
    ])
    // a knot never active here: its divert says where it leads, not how it reads, though step 3 would pass it
    assert.deepEqual(sale.diverts, [{ to: "收摊", whenText: "步数 ≥ 3" }])
    assert.deepEqual([start.read, sale.read], [true, false])

    // the sale's event moves the story on in the call that gives it
    const sold = yield* story({ state: at({ 灯: "点亮", 步数: 2 }), events: ["成交"] })
    assert.deepEqual(sold.activeKnots, ["成交"])
    assert.deepEqual([sold.knots[0].standing, sold.knots[1].standing], ["left", "entered"])
    assert.deepEqual(sold.knots[1].from, ["开摊"])
    assert.equal(sold.knots[0].diverts[0].fired, true)
    assert.equal(sold.knots[1].read, true)

    // given active, the second act stays with the event gone, its brief unread while the lamp is out
    const kept = yield* story({ state: at({ 步数: 2 }), activeKnots: ["成交"] })
    assert.deepEqual(kept.activeKnots, ["成交"])
    assert.equal(kept.knots[1].standing, "kept")
    assert.equal(kept.knots[1].read, false)
    assert.deepEqual(kept.knots[1].when, {
      whenText: "灯 = 点亮",
      whenResult: false,
      whenDetails: [{ path: "灯", label: "灯", expr: "灯 = 点亮", passed: false, actual: "未点" }],
    })
    assert.deepEqual(kept.knots[1].diverts[0].whenDetails, [
      { path: "步数", label: "步数", expr: "步数 ≥ 3", passed: false, actual: 2 },
    ])

    // and closes the stall at step 3; one call settles a chain of diverts
    const closing = yield* story({ state: at({ 步数: 3 }), activeKnots: ["成交"] })
    assert.deepEqual(closing.activeKnots, ["收摊"])
    assert.deepEqual([closing.knots[1].standing, closing.knots[2].standing], ["left", "entered"])
    const chained = yield* story({ state: at({ 步数: 3 }), events: ["成交"] })
    assert.deepEqual(chained.activeKnots, ["收摊"])
    assert.deepEqual(
      chained.knots.map((k) => [k.standing, k.from ?? []]),
      [
        ["left", []],
        ["left", ["开摊"]],
        ["entered", ["成交"]],
      ],
    )
  }),
)

it.effect("a script threading state through acts cannot fall into a storybook with no knot active", () =>
  Effect.gen(function* () {
    // chat 74: activeKnots [] on the first act ran three acts on a storybook that never started, and said nothing
    const logic = `export function act(s, a) {
      if (a.type === "sell") return { state: { ...s, 步数: s.步数 + 1 }, events: ["成交"] }
      return { state: { ...s, 步数: s.步数 + 1 } }
    }`
    const act = (input: object) =>
      worldActOp.run({ stateSpec, logic, storybook, node: 0, ...input } as never, IN_PROCESS)
    const empty = yield* Effect.flip(act({ action: { type: "sell" }, activeKnots: [] }))
    assert.equal(empty.code, "rejected")
    assert.match(empty.message, /^activeKnots is empty, but a storybook always has a knot active/)
    const typo = yield* Effect.flip(act({ action: { type: "sell" }, activeKnots: ["成交了"] }))
    assert.equal(typo.message, "activeKnots names 成交了, not a knot of this storybook: its knots are 开摊, 成交, 收摊")
    const story = yield* Effect.flip(worldStoryOp.run({ stateSpec, storybook, activeKnots: [] }, IN_PROCESS))
    assert.match(story.message, /^activeKnots is empty/)

    // left out, the first act starts from the start knots; threaded, the next go on from there to the end knot,
    // which stays active
    const first = yield* act({ action: { type: "sell" } })
    assert.deepEqual(first.activeKnots, ["成交"])
    const last = yield* Effect.reduce(
      [1, 2],
      () => first,
      (r, node) =>
        act({ action: { type: "wait" }, node, state: r.state, actCount: r.actCount, activeKnots: r.activeKnots }),
    )
    assert.deepEqual(last.activeKnots, ["收摊"])
  }).pipe(Effect.provideService(CodeSandbox, { preparePure: bunPreparePure, runCodeMode: bunRunCodeModeEffect })),
)
