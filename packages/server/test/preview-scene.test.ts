import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { withServer } from "./helpers.ts"

const bell = {
  id: "bell",
  title: "钟亭",
  fiction: [{ id: "tide", text: "潮水上涨。", when: { path: "derived.rising", is: true } }],
  greetings: [{ text: "半夜无声。", patches: [{ op: "replace", path: "/n", value: 2 }] }],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { n: { type: "integer", minimum: 0 } }, required: ["n"] },
    initial: { n: 0 },
  },
  logic:
    "export function act(s){return {state:{n:s.n+1}, events:['ring']}} export function derive(s){return {rising:s.n===1}}",
  storybook: {
    knots: [
      {
        id: "quiet",
        kind: "start",
        title: "静",
        brief: "无人登亭。",
        diverts: [{ to: "wake", when: { event: "ring" } }],
      },
      {
        id: "wake",
        kind: "beat",
        title: "醒",
        brief: "守夜人醒了。",
        when: { event: "ring" },
        diverts: [{ to: "gone", when: { event: "flee" } }],
      },
      { id: "gone", kind: "end", title: "去", brief: "守夜人下山。" },
    ],
  },
}
const post = async (base: string, path: string, body: unknown) => {
  const r = await fetch(base + "/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return { status: r.status, body: await r.json() }
}
test("a draft's simulated turn follows world.act through the Prompt Tree without replaying its opening or history", async () => {
  const sandbox = await prepareBunSandbox()
  const lib = library({
    data: open(":memory:"),
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  await withServer(lib, async (base) => {
    const created = await post(base, "capabilities/cards.draft", { card: bell, summary: "钟亭" })
    assert.equal(created.body.ok, true, JSON.stringify(created.body))
    const draft = created.body.draft.id
    const acted = await post(base, "capabilities/world.act", { draft, node: 8, action: { type: "ring" } })
    assert.equal(acted.status, 200, JSON.stringify(acted.body))
    const { state, events, activeKnots } = acted.body
    assert.deepEqual(activeKnots, ["wake"])
    const input = "上楼。"
    const preview = (scene: unknown, extra = {}) =>
      post(base, "capabilities/prompt.preview", { draft, scene, input, ...extra })
    const history = [{ id: 7, input: "开门。", told: ["门开了。"], prose: "月色映上石阶。" }]
    const scene = { state, events, activeKnots, history }
    const result = await preview(scene)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    const text = JSON.stringify(result.body.messages)
    for (const expected of ["潮水上涨。", "守夜人醒了。", "上楼。", "开门。", "门开了。", "月色映上石阶。"])
      assert.ok(text.includes(expected), text)
    assert.doesNotMatch(text, /半夜无声|无人登亭|守夜人下山/)
    assert.ok(result.body.size.transcript.tokens > 0)
    const tree = await post(base, "preview", { facet: "card", candidateCard: bell, input: { text: input }, scene })
    assert.equal(tree.status, 200)
    assert.deepEqual(result.body.messages, tree.body.wiredMessages ?? tree.body.messages)
    assert.deepEqual(tree.body.opening.state, { n: 1 })
    assert.equal(tree.body.opening.greetingIndex, null)
    const inferred = await preview({ state, events })
    assert.match(JSON.stringify(inferred.body.messages), /守夜人醒了/)
    assert.equal(inferred.body.size.transcript.tokens, 0)
    assert.match(JSON.stringify(inferred.body.diagnostics), /No history/)
    const held = await preview({ state, activeKnots, events: ["ring", "flee"] })
    assert.match(JSON.stringify(held.body.messages), /守夜人醒了/)
    assert.doesNotMatch(JSON.stringify(held.body.messages), /守夜人下山/)
    const silent = await preview({ state, activeKnots })
    assert.doesNotMatch(JSON.stringify(silent.body.messages), /守夜人醒了/)
    assert.equal((await preview(scene, { opening: 0 })).status, 400)
    const request = { facet: "card", candidateCard: bell, scene }
    assert.equal((await post(base, "preview", { ...request, fields: { "/n": 0 } })).status, 400)
    assert.equal((await post(base, "preview", { ...request, events: [] })).status, 400)
    assert.equal((await post(base, "preview", { ...request, scene: { state, knot: "wake" } })).status, 400)
    for (const [bad, why] of [
      [{ ...scene, state: { n: -1 } }, /scene.state.*n/],
      [{ ...scene, history: [...history, ...history] }, /scene.history/],
      [{ ...scene, activeKnots: [] }, /scene.activeKnots/],
      [{ ...scene, activeKnots: ["wake", "wake"] }, /scene.activeKnots.*twice/],
      [{ ...scene, activeKnots: ["other"] }, /scene.activeKnots.*other/],
    ] as const) {
      const failure = await preview(bad)
      assert.equal(failure.status, 400, JSON.stringify(failure.body))
      assert.match(failure.body.message, why)
      assert.equal((await post(base, "preview", { facet: "card", candidateCard: bell, scene: bad })).status, 400)
    }
    const opening = await post(base, "capabilities/prompt.preview", { draft })
    assert.match(JSON.stringify(opening.body.messages), /半夜无声/)
    assert.deepEqual((await post(base, "capabilities/cards.list", {})).body.cards, [])
  })
})

test("an explicit null snapshot reaches derive instead of selecting the initial state", async () => {
  const sandbox = await prepareBunSandbox()
  const lib = library({ data: open(":memory:"), preparePure: sandbox.preparePure })
  const candidateCard = {
    id: "dark",
    fiction: [{ id: "dark", when: { path: "derived.dark", is: true }, text: "灯灭了。" }],
    greetings: [],
    lore: [],
    guard: [],
    state: { schema: { type: ["string", "null"] }, initial: "on" },
    logic: "export function derive(s) { return { dark: s === null } }",
  }
  await withServer(lib, async (base) => {
    const result = await post(base, "preview", { facet: "card", candidateCard, scene: { state: null } })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.match(JSON.stringify(result.body.messages), /灯灭了/)
  })
})
