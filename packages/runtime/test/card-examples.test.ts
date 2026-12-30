// The card-author skill's example cards (skills/card-author/examples) stay what they teach: zero lint diagnostics, their
// scenarios play, and their mechanisms and views project as an author is told they do.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Effect, Stream } from "effect"
import { BUILTIN_AGENTS, cardAgents, resolveAgents, type AgentDeltas } from "../src/agents/index.ts"
import { prepareCard } from "../src/assembly.ts"
import { validateCard } from "../src/author.ts"
import { computeLogicAct } from "../src/capabilities/world.ts"
import type { Card } from "../src/card.ts"
import { eligibleEmptyViews, previewFrontendViews } from "../src/frontend/project.ts"
import { resolve as resolveLayer } from "../src/layer.ts"
import { NodeId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeSession } from "../src/session.ts"
import { applyPatch, compileState } from "../src/state.ts"
import { actSeed } from "../src/turn-fold.ts"
import { parseCard } from "../support/author.ts"
import { committed } from "../support/perform.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { playScenario, runScenario } from "../support/scenario.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { viewNode } from "../support/view-node.ts"

const dir = resolve(import.meta.dirname, "../../../skills/card-author/examples")
const read = (name: string) => readFileSync(resolve(dir, name), "utf8")
const load = (name: string) => validateCard(parseCard(read(name)), { preparePure: bunPreparePure })
const scenario = (name: string): unknown => Bun.YAML.parse(read(name))

test("The zero-state, zero-view starter template passes validation and plays a smoke turn cleanly", async () => {
  const { card, diagnostics } = load("starter.yaml")
  assert.deepEqual(diagnostics, [])
  assert.equal(card!.state, undefined)
  assert.equal(card!.logic, undefined)
  assert.equal(card!.views, undefined)
  const results = await runScenario(card!)
  assert.equal(results.length, 1)
  assert.equal(results[0].proseStatus, "generated")
})

test("interlude.yaml runs silent off-camera turns at zero model cost and folds only selective narrative into <world_interlude>", async () => {
  const { card, diagnostics } = load("interlude.yaml")
  assert.deepEqual(diagnostics, [])
  assert.equal(card!.views, undefined)

  const plays = scenario("interlude.scenario.yaml")
  const { results, notes } = await playScenario(card!, plays)
  assert.deepEqual(notes, [], "every field logic.act writes carries x-authority: logic")
  assert.deepEqual(
    results.map((r) => [r.proseStatus, r.state, r.events]),
    [
      ["omitted", { tide: 1, ink_case: false }, []],
      ["omitted", { tide: 2, ink_case: false }, []],
      ["generated", { tide: 3, ink_case: true }, ["tide_ready"]],
    ],
  )

  // Inspect exact model call counts and compiled narrate messages across the 2 silent turns and the divert turn
  const calls: string[] = []
  const narratePrompts: string[][] = []
  const model = fake((call) => {
    const doc = readStage(call)
    calls.push(doc.phase)
    if (doc.phase === "narrate") {
      narratePrompts.push(call.prompt.map(fakeText))
      return { text: "老艄公弯腰解开麻缆：“潮平三阶了，二位登船吧。”" }
    }
    return defaultAnswer(doc, { state: { ink_case: true }, events: [] })
  })
  const session = makeSession({
    card: card!,
    rows: () => plain,
    model: () => model,
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  committed(session.perform({ kind: "greet", greeting: 0 }))

  const advance = async (text: string) => {
    await Effect.runPromise(
      Stream.runDrain(session.perform({ kind: "advance", input: { text }, action: { type: "wait" } })),
    )
    return session.node(session.log.head!)
  }

  const step1 = await advance("")
  const step2 = await advance("")
  assert.equal(step1.turn.proseStatus, "omitted")
  assert.equal(step2.turn.proseStatus, "omitted")
  assert.deepEqual(calls, [], "silent turns consume zero model calls")

  const step3 = await advance("我端起茶碗，打量石桩旁那只沾着松烟墨迹的油布长匣。")
  assert.equal(step3.turn.proseStatus, "generated")
  assert.deepEqual(step3.state, { tide: 3, ink_case: true })
  assert.equal(narratePrompts.length, 1)

  const sent = narratePrompts[0]
  assert.deepEqual(
    sent.filter((m) => m.includes("<world_interlude>")),
    [
      "<world_interlude>\n芦苇小径尽头走来一名背油布长匣的夜渡客，在拴船石桩旁收步候船。\n</world_interlude>",
      "<world_interlude>\n海口顶上来的晚潮漫过埠头第三级青石，乌篷渡船稳稳浮了起来。\n</world_interlude>",
    ],
  )
  const turnMsg = sent.find((m) => m.includes("<turn_state>")) ?? ""
  assert.match(turnMsg, /"tide":\s*3/)
  assert.doesNotMatch(turnMsg, /ink_case/, "x-hidden field stays out of <turn_state>")
})

test("inline-strip.yaml passes validation and mounts its latest-residency inline HUD strip", async () => {
  const { card, diagnostics } = load("inline-strip.yaml")
  assert.deepEqual(diagnostics, [])
  const [hud, ...rest] = previewFrontendViews(await viewNode(card!))
  assert.deepEqual(rest, [])
  assert.equal(hud.id, "hud")
  assert.equal(hud.mounted, true)
  assert.equal(hud.residency, "latest")
  assert.deepEqual(hud.frame, { surface: "inline", height: 112 })
  assert.equal(hud.snapshot?.meta["/warmth"]?.band, "steady")
  assert.equal(hud.snapshot?.meta["/warmth"]?.bandLabel, "平稳")
  assert.equal(hud.snapshot?.derived.pack_total, 3)
})

const checked = load("status-view.yaml")
test("The `hud` and `radio` views project state, meta, derived, and theaters cleanly on turn 2", async () => {
  assert.deepEqual(checked.diagnostics, [])
  const card = checked.card!
  const theaters = resolveLayer(card, plain).theaters
  const results = await runScenario(card, scenario("status-view.scenario.yaml"))
  assert.equal(results.length, 3)
  assert.deepEqual(results[2].theaters.voices, [], "a quiet radio is an empty broadcast")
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
      derived: { supply_total: 9 },
    },
    theaters,
    compiledState: compileState(card.state),
    names: card.names ?? {},
    catalogs: card.catalogs,
    head: true,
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

const RADIO = "card:status-view:radio_operator"
/** One turn of the hut, each role's calls kept apart by the role that made them. `radio` answers for the companion. */
const hut = async (card: Card, radio: ((o: FakeCall) => FakeReply) | undefined, settings: AgentDeltas = {}) => {
  const calls: { role: string; o: FakeCall }[] = []
  const session = makeSession({
    card,
    rows: () => plain,
    agents: () => resolveAgents(settings, [...BUILTIN_AGENTS, ...cardAgents(card.id, card.agents!)]),
    model: (_phase, _node, task, role = "builtin:worldkeeper") => {
      if (role === RADIO && !radio) throw new NoModel({ agent: role, ...(task && { work: task }) })
      return fake((o) => {
        const doc = readStage(o)
        if (doc.phase !== "narrate") calls.push({ role, o })
        if (role === RADIO) return radio!(o)
        return defaultAnswer(doc, { state: { warmth: 8 }, options: ["添柴"] })
      })
    },
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  committed(session.perform({ kind: "greet", greeting: 0 }))
  await Effect.runPromise(Stream.runDrain(session.perform({ kind: "advance", input: { text: "我听电台。" } })))
  const node = session.node(session.log.head!)
  const said = (role: string) => calls.filter((c) => c.role === role).map(({ o }) => o.prompt.map(fakeText).join("\n"))
  return { node, calls, said }
}

test("status-view's radio companion has no model until the player gives it one, and nothing else waits for it", async () => {
  const { node, said } = await hut(checked.card!, undefined)
  assert.deepEqual(node.turn.theaters, { options: ["添柴"] })
  assert.equal((node.state as { warmth: number }).warmth, 8)
  assert.equal(node.turn.proseStatus, "generated")
  assert.equal(node.turn.stages?.record?.status, "committed")
  assert.deepEqual([said("builtin:worldkeeper").length, said("builtin:sweep").length, said(RADIO).length], [1, 1, 0])
})

test("given a model, the radio is written under the companion's own settings, on what the story has made public", async () => {
  const secret = "地窖里藏着一个人"
  const base = checked.card!
  const { diagnostics, card } = validateCard(
    {
      ...base,
      state: {
        schema: {
          ...base.state!.schema,
          properties: {
            ...(base.state!.schema as { properties: object }).properties,
            cellar: { type: "string", "x-hidden": true },
          },
        },
        initial: { ...(base.state!.initial as object), cellar: secret },
      },
      lore: [...base.lore, { id: "cellar", summary: "地窖", layers: [secret], unlock: { any: [] } }],
    },
    { preparePure: bunPreparePure },
  )
  assert.deepEqual(
    diagnostics.filter((d) => d.level === "error"),
    [],
  )
  const broadcast = [{ who: "三号道班", says: "单边不通。" }]
  const { node, calls, said } = await hut(
    card!,
    (o) =>
      o.prompt.some((m) => m.role === "tool")
        ? { text: "", toolCalls: [{ name: "commit", input: { voices: broadcast } }] }
        : { text: "", toolCalls: [{ name: "history_search", input: { query: "电台" } }] },
    {
      [RADIO]: { works: { product: { userAdditions: "台站都报海拔。" } } },
      "builtin:sweep": { works: { product: { userAdditions: "每条不超过十个字。" } } },
    },
  )
  assert.deepEqual(node.turn.theaters.voices, broadcast)
  const heard = said(RADIO)
  assert.equal(heard.length, 2)
  assert.match(heard[0], /短波电台/)
  assert.match(heard[0], /台站都报海拔/)
  assert.doesNotMatch(heard[0], /每条不超过十个字/)
  assert.match(said("builtin:sweep")[0], /每条不超过十个字/)
  // neither the state nor lore not yet delivered, in its document or in what it looked up
  for (const text of heard) assert.doesNotMatch(text, /<state>|地窖里/)
  const tools = calls.find((c) => c.role === RADIO)!.o.tools!.map((t) => t.name)
  assert.deepEqual(tools.toSorted(), ["commit", "history_read", "history_search", "read_output"])
})

test("card view --views prepares card logic before projecting views", async () => {
  const input = await viewNode(checked.card!)
  assert.deepEqual(
    input.views.map((view) => view.id),
    ["hud", "radio"],
  )
})

test("The stream view draws the whole line: one view in the reading flow's place, with its window and its theater", async () => {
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
    eligibleEmptyViews(card!.views, "stream", {}).map((v) => v.id),
    ["letters"],
  )
})

test("The stage view shapes a traveler on the empty story, and what its preview shows is what setting out lands", async () => {
  const { card, diagnostics } = load("stage-caravan.yaml")
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(card!.greetings, [])
  // the stage opens the empty story itself, as it says (mountOnEmpty)
  assert.deepEqual(
    eligibleEmptyViews(card!.views, "stage", {}).map((v) => v.id),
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
