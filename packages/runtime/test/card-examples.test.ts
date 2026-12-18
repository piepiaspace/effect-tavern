// The card-author skill's example cards (skills/card-author/examples) stay what they teach: zero lint diagnostics, their
// scenarios play, and their views project as an author is told they do.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { prepareCard } from "../src/assembly.ts"
import { validateCard } from "../src/author.ts"
import { computeLogicAct } from "../src/capabilities/world.ts"
import { eligibleEmptyViews, previewFrontendViews } from "../src/frontend/project.ts"
import { resolve as resolveLayer } from "../src/layer.ts"
import { NodeId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { applyPatch, compileState } from "../src/state.ts"
import { actSeed } from "../src/turn-fold.ts"
import { parseCard } from "../support/author.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { playScenario, runScenario } from "../support/scenario.ts"
import { viewNode } from "../support/view-node.ts"

const dir = resolve(import.meta.dirname, "../../../skills/card-author/examples")
const read = (name: string) => readFileSync(resolve(dir, name), "utf8")
const load = (name: string) => validateCard(parseCard(read(name)), { preparePure: bunPreparePure })
const scenario = (name: string): unknown => Bun.YAML.parse(read(name))

const checked = load("status-view.yaml")
test("The `hud` and `radio` views project state, meta, derived, and theaters cleanly on turn 2", async () => {
  assert.deepEqual(checked.diagnostics, [])
  const card = checked.card!
  const theaters = resolveLayer(card, plain).theaters
  const results = await runScenario(card, scenario("status-view.scenario.yaml"))
  assert.equal(results.length, 2)
  const last = results[1]
  const reports = previewFrontendViews({
    views: card.views ?? [],
    node: {
      id: NodeId.make(2),
      parent: NodeId.make(1),
      input: { text: "" },
      invocations: [],
      prose: "",
      theater: last.theaters,
      proseStatus: "generated",
      deliverySummary: [],
      changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
      state: last.state,
      latestContext: { state: last.state, derived: { supply_total: 9 } },
    },
    theaters,
    compiledState: compileState(card.state),
    names: card.names ?? {},
    catalogs: card.catalogs,
    head: true,
    greetings: card.greetings.length,
  })
  const hud = reports.find((r) => r.id === "hud")!
  const radio = reports.find((r) => r.id === "radio")!
  assert.equal(hud.mounted, true)
  assert.equal(radio.mounted, true)
  assert.deepEqual(hud.snapshot?.value, ["请护林员进屋", "把门关上", "重新点灯"])
  assert.equal(hud.snapshot?.meta["/warmth"]?.band, "warm")
  assert.equal(hud.snapshot?.meta["/warmth"]?.bandLabel, "稳定")
  assert.equal(hud.snapshot?.meta["/warmth"]?.ratio, 0.6)
  assert.equal(hud.snapshot?.derived.supply_total, 9)
  assert.equal(Array.isArray(radio.snapshot?.value) ? radio.snapshot.value.length : -1, 2)
  assert.equal((radio.snapshot?.state as { weather?: string } | undefined)?.weather, "晴")
})

test("card view --views prepares card logic before projecting views", async () => {
  const input = await viewNode(checked.card!)
  assert.deepEqual(
    input.views.map((view) => view.id),
    ["hud", "radio"],
  )
})

test("The minimal starter template also passes validation with zero diagnostics", () => {
  assert.deepEqual(load("starter.yaml").diagnostics, [])
})

test("The L3 stream draws the whole line: one view in the reading flow's place, with its window and its theater", async () => {
  const { card, diagnostics } = load("stream-letters.yaml")
  assert.deepEqual(diagnostics, [])
  const plays = scenario("stream-letters.scenario.yaml")
  assert.equal((await runScenario(card!, plays)).length, 2)
  const [letters, ...rest] = previewFrontendViews(await viewNode(card!, { scenario: plays }))
  assert.deepEqual(rest, [])
  assert.deepEqual([letters.id, letters.frame, letters.mounted], ["letters", { surface: "stream" }, true])
  const snap = letters.snapshot!
  assert.equal(snap.view.surface, "stream")
  // the greeting and two letters, each titled by its postmark; the last is the turn the view stands on
  assert.deepEqual(
    snap.history?.map((t) => [t.number, t.heading]),
    [
      [1, "十月二十九日 · 北风"],
      [2, "十一月八日 · 起雾"],
      [3, "十一月十九日 · 晴"],
    ],
  )
  assert.equal(snap.history?.at(-1), snap.turn)
  assert.deepEqual(snap.history?.[1].theaters.enclosed, ["一片压干的海石竹"])
  // it opens the empty story itself (mountOnEmpty), though the card has a greeting to open with
  assert.deepEqual(
    eligibleEmptyViews(card!.views, "stream", { greetings: card!.greetings.length }).map((v) => v.id),
    ["letters"],
  )
})

test("The L4 stage shapes a traveler on the empty story, and what its preview shows is what setting out lands", async () => {
  const { card, diagnostics } = load("stage-caravan.yaml")
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(card!.greetings, [])
  // a stage of a card with no greeting mounts on the empty story unsaid
  assert.deepEqual(
    eligibleEmptyViews(card!.views, "stage", { greetings: 0 }).map((v) => v.id),
    ["caravan"],
  )
  const plays = scenario("stage-caravan.scenario.yaml")
  const { session, results, notes } = await playScenario(card!, plays)
  assert.equal(results.length, 3)
  assert.deepEqual(notes, [], "every field an act writes is the logic's")

  // tavern.previewAct("create", …) on the empty story runs the act on the starting state under the seed the first
  // turn draws (the world door's: the next node, its first act): the same state the advance committed
  const first = Log.path(session.log)[0]
  const create = (plays as { steps: { action: { type: string; payload: never } }[] }).steps[0].action
  const logic = prepareCard(card!, 0, undefined, { preparePure: bunPreparePure }).logic!
  const compiled = compileState(card!.state)
  const previewed = computeLogicAct(logic, compiled, card!.state!.initial, actSeed(first.id, 1), create)
  assert.deepEqual(applyPatch(card!.state!.initial, previewed.patches), session.node(first.id).state)

  const [caravan] = previewFrontendViews(await viewNode(card!, { scenario: plays }))
  assert.deepEqual([caravan.id, caravan.frame, caravan.mounted], ["caravan", { surface: "stage" }, true])
  assert.equal(card!.views![0].chrome, "minimal")
  const snap = caravan.snapshot!
  assert.deepEqual(
    snap.history?.map((t) => t.told),
    [
      ["阿古，牧驼人出身，带着水囊和罗盘，九囊水，牵着骆驼从石门驿往西走，要去十站外的月泉。", "出发这天刮着西风。"],
      ["走了一站，从石门驿到了黑戈壁。", "傍晚起了风。"],
      ["在黑戈壁歇了一天。"],
    ],
  )
  assert.equal(snap.history?.[1].input.text, "我数着骆驼的步子走。")
  assert.deepEqual(snap.derived, {
    ready: true,
    epithet: "认得路的牧驼人",
    stations: [
      "石门驿",
      "黑戈壁",
      "风蚀城",
      "枯井",
      "白碱滩",
      "鸣沙梁",
      "骆驼刺坡",
      "废烽燧",
      "盐泽",
      "红柳湾",
      "月泉",
    ],
    station: "黑戈壁",
    staminaMax: 5,
    odds: 100,
    rest: 2,
    people: null,
  })
})
