// What a card's mechanisms come to, one minimal card per mechanism: a card with nothing in it but
// prose, turns passed off camera, an inline strip, two views over theaters (`panels`), a stream over the whole
// line, and a stage that opens the empty story. Every one lints clean, and its scenario plays with no model.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeText } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { prepareCard } from "../src/assembly.ts"
import { validateCard } from "../src/author.ts"
import { computeLogicAct } from "../src/capabilities/world.ts"
import type { Card } from "../src/card.ts"
import { eligibleEmptyViews, previewFrontendViews } from "../src/frontend/project.ts"
import { resolve as resolveLayer } from "../src/layer.ts"
import { CardId, NodeId, ProductId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeSession } from "../src/session.ts"
import { applyPatch, compileState } from "../src/state.ts"
import { actSeed } from "../src/turn-fold.ts"
import { committed } from "../support/perform.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { playScenario, runScenario } from "../support/scenario.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { viewNode } from "../support/view-node.ts"
import { bare } from "./cards/index.ts"
import { panels } from "./cards/media.ts"

/** A card of `own` over the smallest one there is, linted as an author's file is: no diagnostic of any level. */
const built = (id: string, own: Partial<Card>): Card => {
  const { card, diagnostics } = validateCard({ ...bare, id: CardId.make(id), ...own }, { preparePure: bunPreparePure })
  assert.deepEqual(diagnostics, [])
  return card!
}
const strings = (maxItems: number) => ({ type: "array", items: { type: "string" }, maxItems })

test("a card of prose alone has no state, logic or views, and plays a turn", async () => {
  const card = built("zero", {})
  assert.equal(card.state, undefined)
  assert.equal(card.logic, undefined)
  assert.equal(card.views, undefined)
  const results = await runScenario(card)
  assert.equal(results.length, 1)
  assert.equal(results[0].proseStatus, "generated")
})

test("turns under narrate: false cost no model call, and only what an act told is folded into <world_interlude>", async () => {
  const reached = { path: "tide", op: "gte", value: 3 } as const
  const card = built("interlude", {
    state: {
      schema: {
        type: "object",
        properties: {
          tide: { type: "integer", minimum: 0, maximum: 3, "x-label": "水位", "x-authority": "logic" },
          noticed: {
            type: "boolean",
            "x-label": "已留意",
            "x-hidden": true,
            "x-prompt": "玩家提起那件东西时为 true，没有提起时保持原值",
          },
        },
        required: ["tide", "noticed"],
      },
      initial: { tide: 0, noticed: false },
    },
    logic: `const NOTES = { 2: "第二步的变化。", 3: "第三步的变化。" }
export function act(state, action) {
  if (action.type !== "wait") throw new Error("unknown action " + action.type)
  const tide = Math.min(3, state.tide + 1)
  const note = tide !== state.tide ? NOTES[tide] : undefined
  return { state: { ...state, tide }, events: tide === 3 ? ["tide_ready"] : [], ...(note ? { narrative: note } : {}) }
}`,
    storybook: {
      knots: [
        {
          id: "wait",
          kind: "start",
          title: "等待",
          brief: "水位还没有到。",
          pipeline: { narrate: false, record: false },
          diverts: [{ to: "ready", when: reached }],
        },
        {
          id: "ready",
          kind: "end",
          title: "到了",
          brief: "水位到了。",
          pipeline: { narrate: true, record: true },
        },
      ],
    },
  })
  const wait = { type: "wait" }
  const { results, notes } = await playScenario(card, {
    greeting: 0,
    steps: [
      { action: wait, expect: { state: { tide: 1, noticed: false }, events: [], proseStatus: "omitted" } },
      { action: wait, expect: { state: { tide: 2, noticed: false }, events: [], proseStatus: "omitted" } },
      {
        action: wait,
        text: "我提起那件东西。",
        replies: { narrate: ["正文占位。"], record: [{ state: { noticed: true } }] },
        expect: { state: { tide: 3, noticed: true }, events: ["tide_ready"], proseStatus: "generated" },
      },
    ],
  })
  assert.deepEqual(notes, [], "every field logic.act writes carries x-authority: logic")
  assert.deepEqual(
    results.map((r) => [r.proseStatus, r.state, r.events]),
    [
      ["omitted", { tide: 1, noticed: false }, []],
      ["omitted", { tide: 2, noticed: false }, []],
      ["generated", { tide: 3, noticed: true }, ["tide_ready"]],
    ],
  )

  // the same three turns on a session whose model counts its calls and keeps what the narrator was sent
  const calls: string[] = []
  const narrated: string[][] = []
  const model = fake((call) => {
    const doc = readStage(call)
    calls.push(doc.phase)
    if (doc.phase === "narrate") {
      narrated.push(call.prompt.map(fakeText))
      return { text: "正文占位。" }
    }
    return defaultAnswer(doc, { state: { noticed: true }, events: [] })
  })
  const session = makeSession({
    card,
    rows: () => plain,
    model: () => model,
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  committed(session.perform({ kind: "greet", greeting: 0 }))
  const advance = async (text: string) => {
    await Effect.runPromise(Stream.runDrain(session.perform({ kind: "advance", input: { text }, action: wait })))
    return session.node(session.log.head!)
  }

  const first = await advance("")
  const second = await advance("")
  assert.equal(first.turn.proseStatus, "omitted")
  assert.equal(second.turn.proseStatus, "omitted")
  assert.deepEqual(calls, [], "silent turns consume zero model calls")

  // the act reaches 3, the knot is left before the plan is frozen: this very turn narrates and records
  const third = await advance("我提起那件东西。")
  assert.equal(third.turn.proseStatus, "generated")
  assert.deepEqual(third.state, { tide: 3, noticed: true })
  assert.equal(narrated.length, 1)
  const sent = narrated[0]
  assert.deepEqual(
    sent.filter((m) => m.includes("<world_interlude>")),
    ["<world_interlude>\n第二步的变化。\n</world_interlude>", "<world_interlude>\n第三步的变化。\n</world_interlude>"],
    "the first step told nothing, and nothing is said of it",
  )
  const turnState = sent.find((m) => m.includes("<turn_state>")) ?? ""
  assert.match(turnState, /"tide":\s*3/)
  assert.doesNotMatch(turnState, /noticed/, "x-hidden field stays out of <turn_state>")
})

const warmth = (bands: readonly { id: string; min: number; label: string }[]) => ({
  type: "integer",
  minimum: 0,
  maximum: 10,
  "x-label": "温度",
  "x-bands": bands,
  "x-prompt": "升温加 2，降温减 2，没有变化时不写",
})
const items = {
  type: "array",
  "x-label": "物件",
  "x-prompt": "有变化时写出完整清单，没有变化时不写",
  items: {
    type: "object",
    properties: { name: { type: "string" }, count: { type: "integer", minimum: 0 } },
    required: ["name", "count"],
  },
}
const counted = `export function derive(state) {
  return { total: state.items.reduce((n, item) => n + item.count, 0) }
}`

test("an inline view of the newest turn reads the band its number is in and what the card derives", async () => {
  const card = built("strip", {
    state: {
      schema: {
        type: "object",
        properties: {
          warmth: warmth([
            { id: "low", min: 0, label: "低" },
            { id: "steady", min: 3, label: "平稳" },
            { id: "high", min: 7, label: "高" },
          ]),
          items,
        },
        required: ["warmth", "items"],
      },
      // on the band's own floor: the edge belongs to the band it opens
      initial: {
        warmth: 3,
        items: [
          { name: "甲", count: 2 },
          { name: "乙", count: 1 },
        ],
      },
    },
    logic: counted,
    views: [
      {
        id: ProductId.make("hud"),
        label: "状态栏",
        surface: "inline",
        residency: "latest",
        frame: { height: 112 },
        html: `<p id="band"></p>`,
        script: `document.getElementById("band")!.textContent = tavern.current.meta["/warmth"]?.bandLabel ?? ""`,
      },
    ],
  })
  const [hud, ...rest] = previewFrontendViews(await viewNode(card))
  assert.deepEqual(rest, [])
  assert.equal(hud.id, "hud")
  assert.equal(hud.mounted, true)
  assert.equal(hud.residency, "latest")
  assert.deepEqual(hud.frame, { surface: "inline", height: 112 })
  assert.equal(hud.snapshot?.meta["/warmth"]?.band, "steady")
  assert.equal(hud.snapshot?.meta["/warmth"]?.bandLabel, "平稳")
  assert.equal(hud.snapshot?.derived.total, 3)
})

test("a side dock and a per-turn view take the theaters they consume, with state, meta and derived beside them", async () => {
  const card = built("panels", panels)
  const settled = {
    warmth: 6,
    weather: "晴",
    items: [
      { name: "甲", count: 7 },
      { name: "乙", count: 2 },
    ],
  }
  const spoken = [
    { who: "甲", says: "第一段声音。" },
    { who: "乙", says: "第二段声音。" },
  ]
  const scenario = {
    greeting: 0,
    steps: [
      {
        text: "第一步。",
        replies: {
          narrate: ["正文占位。"],
          record: [{ state: { warmth: 8 }, voices: spoken.slice(0, 1), options: ["一", "二"] }],
        },
        expect: {
          state: { warmth: 8, weather: "雪", items: [{ name: "甲", count: 7 }] },
          theaters: { voices: spoken.slice(0, 1), options: ["一", "二"] },
        },
      },
      {
        text: "第二步。",
        replies: {
          narrate: ["正文占位。"],
          record: [{ state: settled, voices: spoken, options: ["三", "四", "五"] }],
        },
        expect: { state: settled },
      },
    ],
  }
  const results = await runScenario(card, scenario)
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
      derived: { total: 9 },
    },
    theaters: resolveLayer(card, plain).theaters,
    compiledState: compileState(card.state),
    names: card.names ?? {},
    catalogs: card.catalogs,
    head: true,
  })
  const hud = reports.find((r) => r.id === "hud")!
  const radio = reports.find((r) => r.id === "radio")!
  assert.equal(hud.mounted, true)
  assert.equal(radio.mounted, true)
  assert.deepEqual(hud.snapshot?.value, ["三", "四", "五"])
  assert.equal(hud.snapshot?.meta["/warmth"]?.band, "warm")
  assert.equal(hud.snapshot?.meta["/warmth"]?.bandLabel, "稳定")
  assert.equal(hud.snapshot?.meta["/warmth"]?.ratio, 0.6)
  assert.equal(hud.snapshot?.derived.total, 9)
  assert.deepEqual(radio.snapshot?.value, spoken)
  assert.equal((radio.snapshot?.state as { weather?: string } | undefined)?.weather, "晴")

  // `card view --views` prepares the card's logic before it projects them, so `derived` is the code's there too
  const viewed = await viewNode(card, { scenario })
  assert.deepEqual(
    viewed.views.map((view) => view.id),
    ["hud", "radio"],
  )
  assert.equal(previewFrontendViews(viewed)[0].snapshot?.derived.total, 9)
})

test("a stream view draws the whole line: one view in the reading flow's place, with its window and its theater", async () => {
  const card = built("letters", {
    greetings: [{ text: "开场占位。", patches: [{ op: "replace", path: "/mark", value: "标题一" }] }],
    state: {
      schema: {
        type: "object",
        properties: { mark: { type: "string", "x-label": "标题", "x-prompt": "这一轮的标题，没有新标题时不变" } },
        required: ["mark"],
      },
      initial: { mark: "" },
    },
    heading: "/mark",
    theaters: [
      { id: ProductId.make("enclosed"), label: "附件", schema: strings(2), text: "随信附上的东西；没有时给空数组。" },
    ],
    views: [
      {
        id: ProductId.make("letters"),
        label: "信",
        surface: "stream",
        mountOnEmpty: true,
        history: 30,
        consumes: [ProductId.make("enclosed")],
        html: `<ol id="letters"></ol>`,
        script: `tavern.subscribe((snap) => {
  document.getElementById("letters")!.textContent = (snap.history ?? []).map((turn) => turn.heading).join()
})`,
      },
    ],
  })
  const turn = (mark: string, enclosed: string[]) => ({
    text: "来信占位。",
    replies: { narrate: ["回信占位。"], record: [{ state: { mark }, enclosed }] },
    expect: { state: { mark }, theaters: { enclosed } },
  })
  const plays = { greeting: 0, steps: [turn("标题二", ["附件占位"]), turn("标题三", [])] }
  assert.equal((await runScenario(card, plays)).length, 2)
  const [letters, ...rest] = previewFrontendViews(await viewNode(card, { scenario: plays }))
  assert.deepEqual(rest, [])
  assert.deepEqual([letters.id, letters.frame, letters.mounted], ["letters", { surface: "stream" }, true])
  const snap = letters.snapshot!
  assert.equal(snap.view.surface, "stream")
  // the greeting and two letters, each under its heading; the last is the turn the view stands on
  assert.deepEqual(
    snap.history?.map((t) => [t.number, t.heading]),
    [
      [1, "标题一"],
      [2, "标题二"],
      [3, "标题三"],
    ],
  )
  assert.equal(snap.history?.at(-1), snap.turn)
  assert.deepEqual(snap.history?.[1].theaters.enclosed, ["附件占位"])
  // it opens the empty story itself (mountOnEmpty), though the card has a greeting to open with
  assert.deepEqual(
    eligibleEmptyViews(card.views, "stream", {}).map((v) => v.id),
    ["letters"],
  )
})

test("a stage view opens the empty story, and what its preview shows is what the first act lands", async () => {
  const card = built("stage", {
    greetings: [],
    state: {
      schema: {
        type: "object",
        properties: {
          hero: {
            type: "object",
            "x-label": "主角",
            "x-authority": "logic",
            properties: { name: { type: "string" }, legs: { type: "integer", minimum: 1, maximum: 6 } },
            required: ["name", "legs"],
          },
          road: {
            type: "object",
            "x-label": "路上",
            "x-authority": "logic",
            properties: {
              at: { type: "integer", minimum: 0, maximum: 3 },
              day: { type: "integer", minimum: 0 },
              roll: { type: "integer", minimum: 0, maximum: 999_999 },
            },
            required: ["at", "day", "roll"],
          },
        },
        required: ["hero", "road"],
      },
      initial: { hero: { name: "", legs: 1 }, road: { at: 0, day: 0, roll: 0 } },
    },
    over: { path: "/road/at", op: "gte", value: 3 },
    pipeline: { record: false, dream: false },
    logic: `const STATIONS = ["起点", "第一站", "第二站", "终点"]
export function derive(state) {
  return { ready: state.hero.name !== "", stations: STATIONS, station: STATIONS[state.road.at], guide: null }
}
export function act(state, action, env) {
  const roll = Math.floor(env.random() * 1_000_000)
  const { hero, road } = state
  if (action.type === "create") {
    if (hero.name) throw new Error("already set out")
    const { name, legs } = action.payload
    return {
      state: { hero: { name, legs: 1 + legs }, road: { at: 0, day: 1, roll } },
      events: ["出发"],
      narrative: [name + "从起点出发。", "出发这天的天气占位。"],
    }
  }
  const at = action.type === "travel" ? road.at + 1 : road.at
  const told = action.type === "travel" ? "到了" + STATIONS[at] + "。" : "在" + STATIONS[at] + "歇了一天。"
  return { state: { hero, road: { at, day: road.day + 1, roll } }, events: [], narrative: [told] }
}`,
    views: [
      {
        id: ProductId.make("road"),
        label: "路",
        surface: "stage",
        chrome: "minimal",
        mountOnEmpty: true,
        history: 12,
        html: `<button id="go"></button>`,
        script: `document.getElementById("go")!.addEventListener("click", () => {
  void tavern.advance({ action: { type: "create", payload: { name: "甲", legs: 1 } } })
})`,
      },
    ],
  })
  assert.deepEqual(card.greetings, [])
  // the stage opens the empty story itself, as it says (mountOnEmpty)
  assert.deepEqual(
    eligibleEmptyViews(card.views, "stage", {}).map((v) => v.id),
    ["road"],
  )
  const create = { type: "create", payload: { name: "甲", legs: 1 } }
  const narrate = { narrate: ["正文占位。"] }
  const plays = {
    steps: [
      {
        action: create,
        replies: narrate,
        expect: {
          state: { "/hero": { name: "甲", legs: 2 }, "/road/at": 0, "/road/day": 1 },
          events: ["出发"],
          proseStatus: "generated",
          over: false,
        },
      },
      {
        action: { type: "travel" },
        text: "我数着步子走。",
        replies: narrate,
        expect: { state: { "/road/at": 1, "/road/day": 2 }, over: false },
      },
      {
        action: { type: "rest" },
        replies: narrate,
        expect: { state: { "/road/at": 1, "/road/day": 3 }, over: false },
      },
    ],
  }
  const { session, results, notes } = await playScenario(card, plays)
  assert.equal(results.length, 3)
  assert.deepEqual(notes, [], "every field an act writes is the logic's")
  const rolls = results.map((r) => (r.state as { road: { roll: number } }).road.roll)
  assert.equal(new Set(rolls).size, 3, "each turn draws from a seed of its own")
  assert.deepEqual(
    (await playScenario(card, plays)).results.map((r) => r.state),
    results.map((r) => r.state),
    "and the same one every run",
  )
  await playScenario(card, {
    steps: [
      ...plays.steps,
      {
        action: { type: "travel" },
        replies: narrate,
        expect: { state: { "/road/at": 2, "/road/day": 4 }, over: false },
      },
      {
        action: { type: "travel" },
        replies: narrate,
        expect: { state: { "/road/at": 3, "/road/day": 5 }, over: true },
      },
    ],
  })

  // tavern.previewAct("create", …) on the empty story runs the act on the starting state under the seed the first
  // turn draws (the world door's: the next node, its first act): the same state the advance committed
  const first = Log.path(session.log)[0]
  const logic = prepareCard(card, 0, undefined, { preparePure: bunPreparePure }).logic!
  const initial = card.state!.initial
  const previewed = computeLogicAct(logic, compileState(card.state), initial, actSeed(first.id, 1), create)
  assert.deepEqual(applyPatch(initial, previewed.patches), session.node(first.id).state)

  const [road] = previewFrontendViews(await viewNode(card, { scenario: plays }))
  assert.deepEqual([road.id, road.frame, road.mounted], ["road", { surface: "stage" }, true])
  assert.equal(card.views![0].chrome, "minimal")
  const snap = road.snapshot!
  assert.deepEqual(
    snap.history?.map((t) => t.told),
    [["甲从起点出发。", "出发这天的天气占位。"], ["到了第一站。"], ["在第一站歇了一天。"]],
  )
  assert.equal(snap.history?.[1].input.text, "我数着步子走。")
  assert.deepEqual(snap.derived, {
    ready: true,
    stations: ["起点", "第一站", "第二站", "终点"],
    station: "第一站",
    guide: null,
  })
})
