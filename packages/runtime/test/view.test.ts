import { committed, laid } from "../support/perform.ts"
import { beforeAll, test } from "vite-plus/test"
import { CardId, HatId, PackId, ProductId, ResourceId } from "../src/ids.ts"
// src/view.ts against the real thing: the documents a session sends for a turn, captured off a scripted model, hold
// exactly the head fragments, the lookup index and the record asks view prints for the same state. Then bin/card.ts's
// commands as `tavern card` runs them: check's exit code on the fixture cards and on a bad one, an unknown card, --help.
import { fake, type Message } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Card } from "../src/card.ts"
import type { Hat } from "../src/fragment.ts"
import { makeSession } from "../src/session.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { fields, openings, view } from "../src/view.ts"
import { cardFile, cardNames, loadCard, starter as player } from "./cards/index.ts"
import { runCard } from "./command.ts"

// A real turn on 盐道 from its second greeting, with 局势 set on the greeting node: every call's messages kept.
const yandao = await loadCard("yandao")
const scripted = fake((o) => {
  const doc = readStage(o)
  return doc.phase === "narrate" ? { text: "PROSE" } : defaultAnswer(doc, { state: {}, events: [] })
})
const model = () => scripted
const S = makeSession({ card: yandao, rows: () => player, model, runCodeModeEffect: bunRunCodeModeEffect })
const root = laid(S, yandao.greetings[1]).node!.id
const calls = new Map<string, readonly Message[]>()
beforeAll(async () => {
  committed(S.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/局势", value: 8 }] }))
  await Effect.runPromise(
    Stream.runForEach(S.perform({ kind: "advance", parent: root, input: { text: "", note: "继续" } }), (e) =>
      Effect.sync(() => {
        if (e.kind === "call" && !e.product) calls.set(e.phase, e.msgs)
      }),
    ),
  )
})
const text = (m: Message) =>
  typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join("")
const sent = (phase: string) => calls.get(phase)!.map(text)
const at = (stage: "narrate" | "lookup" | "record") =>
  view(yandao, player, { greeting: 1, state: { 局势: "8" }, note: "继续", stage })

// narrate: the document is the one the session sends, made by the turn's own preparation, and every active fragment
// printed in `head` is in it
const n = at("narrate")
test("the view shows the narrate document the session sends", () => {
  assert.deepEqual(n.state, { 局势: 8, 起点: "血案", 记事: [] })
  assert.deepEqual(n.doc.map(text), sent("narrate"))
  assert.match(n.text, /── narrate document: \d+ messages, ~\d+ tokens ──/)
  const on = n.sections[0].text.split(/\n(?=\[)/).filter((f) => !f.split("\n")[0].endsWith("(off)"))
  const head = on.map((f) =>
    f
      .split("\n")
      .slice(1)
      .map((l) => l.slice(4))
      .join("\n"),
  )
  const prefix = sent("narrate").slice(0, 2).join("\n")
  for (const body of head) assert.ok(prefix.includes(body), body)
  assert.match(sent("narrate")[0], /<standing_context>.*全知第三人称/s)
  assert.match(sent("narrate")[1], /<fiction>.*白描/s)
})

test("the lookup view is the document the turn sends, and none when the turn may recall nothing", async () => {
  assert.deepEqual(sent("lookup"), at("lookup").doc.map(text))
  // a turn with no line and nothing told asks lookup nothing: the view says so rather than list plain entries
  const quiet = view(yandao, player, { greeting: 1, stage: "lookup" })
  assert.deepEqual(quiet.doc, [])
  assert.match(quiet.text, /── lookup document: none, the turn asks no model \(nothing it may recall\) ──/)
  const shown = await run("view", cardFile("yandao").pathname, "--stage", "lookup", "--greeting", "1")
  assert.equal(shown.exitCode, 0, shown.stderr)
  assert.match(shown.stdout, /lookup document: none/)
  assert.doesNotMatch(shown.stdout, /Available \(/)
})

test("the catalog view, the same block in the preview and the turn (#168)", async () => {
  assert.match(sent("lookup").join("\n"), /\nAvailable \(1, complete\):\ncard:yandao\n/)
  const r = at("record")
  assert.doesNotMatch(r.sections[0].text, /冷峻白描|全知群像视角/)
  assert.deepEqual(sent("record").slice(0, -1), r.doc.map(text).slice(0, -1))
  // openings: one line per greeting with what its `patches` put in play. ri's third opening sits on the confession
  // threshold: the window is open on turn 1, before the player has said a word (#83, read here, not live).
  const church =
    '"church":{"place":"教堂","time":"午后","attire":"圣女礼装","note":"彩绘玻璃映出温暖光影，空气里有淡淡的熏香与茶香。"}'
  assert.deepEqual(openings(await loadCard("ri"), player), [
    `greeting 0  {"好感度":15,"恋人":false,"哥哥":false,${church}}  bands: band--100  windows: -`,
    `greeting 1  {"好感度":0,"恋人":false,"哥哥":false,${church}}  bands: band--100  windows: -`,
    `greeting 2  {"好感度":60,"恋人":false,"哥哥":false,${church}}  bands: band-60  windows: kokuhaku→2`,
  ])
  // fields: what the client draws each shown field as; ri's 好感度 is a scale cut by its six bands, hidden switches stay out
  assert.deepEqual(fields(await loadCard("ri")), [
    "field /好感度  scale -30..100  cuts 0 20 40 60 80 90",
    "field /church/place  steps 教堂 | 小镇街道 | 面包房 | 市场 | 诊所 | 池边",
    "field /church/time  steps 清晨 | 午后 | 黄昏 | 夜晚",
    "field /church/attire  steps 圣女礼装 | 米色针织私服 | 淡粉约会连衣裙",
    "field /church/note  value",
  ])
  assert.deepEqual(fields(await loadCard("wuxia")), [
    "field /hp  gauge 0..100",
    "field /foe  value",
    "field /bond  scale -30..100  cuts 0 8",
    "field /scene/place  value",
    "field /scene/present/*/name  value",
    "field /scene/present/*/mood  steps calm | tense",
    "field /people/*/name  value",
    "field /people/*/note  value",
  ])
  assert.deepEqual(fields(await loadCard("yandao")), [
    "field /局势  gauge 0..10  cuts 6",
    "field /起点  steps 平静 | 血案",
    "field /记事/*  value",
  ])
  assert.deepEqual(openings(await loadCard("banxing"), player), ["greeting 0  {}  bands: -  windows: -"])
  assert.throws(() => view(yandao, player, { state: { 起点: "fight" } }))
  assert.throws(() => view(yandao, player, { greeting: 5 }), /greeting 5/)
  for (const name of cardNames) assert.equal((await run("check", cardFile(name).pathname)).exitCode, 0, name)
  assert.match(
    (await run("check", cardFile("yandao").pathname)).stdout,
    /^greeting 1 {2}\{"局势":7,"起点":"血案","记事":\[\]\} {2}bands: tense, blood/m,
  )
  const bad: Card = {
    id: CardId.make("bad"),
    fiction: [],
    greetings: [{ text: "开场。" }],
    lore: [{ id: "x", layers: ["一层。"], unlock: { all: [] }, offer: { path: "/ghost", is: 1 } }],
    guard: [],
  }
  const file = join(mkdtempSync(join(tmpdir(), "card-")), "bad.yaml")
  writeFileSync(file, Bun.YAML.stringify(bad))
  const failed = await run("check", file)
  assert.equal(failed.exitCode, 1)
  assert.match(failed.stdout, /error state-path lore\.x\.offer/)
  const missing = await run("view", "nope")
  assert.equal(missing.exitCode, 1)
  assert.match(missing.stderr, /nope/)
  // Lore noise: an entry fully unlocked with no window is one count line, its constant gates are not explained, and a
  // stage that reads no lore (record) prints neither the list nor the lore gates.
  const open: Card = {
    ...yandao,
    lore: [...yandao.lore, { id: "plain", layers: ["常识。"], unlock: { all: [] }, offer: { any: [] } }],
  }
  const narrated = view(open, player)
  assert.match(
    section(narrated, "lore")!,
    /^yandao {2}layer 1\/2[^]*\n\(1 more fully unlocked, no window; --lore lists them\)(?:\n|$)/m,
  )
  assert.match(section(view(open, player, { lore: true }), "lore")!, /\nplain {2}layer 1\/1/)
  assert.match(section(narrated, "gates")!, /lore\.yandao\./)
  assert.doesNotMatch(section(narrated, "gates")!, /lore\.plain\./)
  const recorded = view(open, player, { stage: "record" })
  assert.equal(section(recorded, "lore"), undefined)
  assert.doesNotMatch(section(recorded, "gates")!, /lore\./)
  // sections: the lore row counts them with their hooks; the lookup preview lists them under the always-on face as the
  // session does, the narrate preview never.
  {
    const card: Card = {
      ...yandao,
      lore: [
        {
          id: "keeper",
          title: "The keeper of the salt road.",
          layers: ["The keeper of the salt road."],
          sections: [
            {
              id: "past",
              title: "The keeper's years before the road.",
              text: "The keeper's years before the road. Long.",
            },
          ],
          activation: "always",
          unlock: { all: [] },
          offer: { any: [] },
        },
      ],
    }
    // a line to read for: a turn with none asks lookup nothing (pre-turn.ts `recallable`)
    const preview = (stage: "narrate" | "lookup") => view(card, player, { stage, input: "说说守路人。" })
    assert.match(
      preview("lookup").sections.find((s) => s.name === "lore")!.text,
      /^keeper {2}layer 1\/1 {2}1 sections.*\n {4}The keeper of the salt road\.\n {4}#past The keeper's years before the road\.$/m,
    )
    assert.match(
      preview("lookup").doc.map(text).join("\n"),
      /\(resident: sections only\)\n  card:keeper#past .*The keeper's years/,
    )
    const narrated = preview("narrate").doc.map(text).join("\n")
    assert.ok(narrated.includes("The keeper of the salt road.") && !narrated.includes("#past"))

    // Pack entry front matter + sections in CLI view (`lore` section and `lookup` document)
    const withPack = (stage: "narrate" | "lookup") =>
      view(
        card,
        {
          ...player,
          pack: {
            id: PackId.make("craft"),
            name: "Craft",
            entries: [
              {
                id: "cinema",
                title: "电影化场景调度",
                summary: "潜台词与空间张力",
                text: "正文第一句。",
                sections: [
                  { id: "subtext", title: "潜台词节奏", text: "子节一。" },
                  { id: "blocking", text: "子节二。" },
                ],
              },
            ],
          },
        },
        { stage, input: "说说守路人。" },
      )
    assert.match(
      withPack("lookup").sections.find((s) => s.name === "lore")!.text,
      /craft\/cinema {2}\(craft\) {2}2 sections {2}in the index\n {4}电影化场景调度 — 潜台词与空间张力\n {4}#subtext 潜台词节奏\n {4}#blocking$/m,
    )
    assert.match(withPack("lookup").doc.map(text).join("\n"), /pack:craft\/cinema \| 电影化场景调度 — 潜台词与空间张力/)
  }
  // Empty-history preview uses the same state, permissions and state-expanded asks as a real turn.
  {
    const baseProps = (yandao.state!.schema as { properties: Record<string, unknown> }).properties
    const card: Card = {
      ...yandao,
      state: {
        schema: {
          ...yandao.state!.schema,
          properties: {
            ...baseProps,
            scene: {
              type: "object",
              properties: { place: { type: "string" } },
              required: ["place"],
            },
          },
          required: ["局势", "起点", "记事", "scene"],
        },
        initial: { ...(yandao.state!.initial as Record<string, unknown>), scene: { place: "inn" } },
      },
      theaters: [
        {
          id: ProductId.make("scene"),
          on: true,
          inputPhase: "postState",
          text: "At {{state.scene.place}}, score {{state.局势}}",
        },
      ],
      lore: [
        {
          id: "manual",
          layers: ["PLAYER ONLY"],
          access: { model: false, player: true },
          unlock: { all: [] },
          offer: { any: [] },
        },
        {
          id: "clue",
          layers: ["Clue in the index.", "The seal is broken."],
          unlock: [{ all: [] }, { any: [] }],
          offer: { path: "lore.manual.shown", is: 1 },
        },
        { id: "quiet", layers: ["SEARCHABLE"], unlock: { all: [] }, offer: { any: [] } },
        { id: "auto", layers: ["AUTOMATIC"], activation: "always", unlock: { all: [] }, offer: { any: [] } },
        {
          id: "missing",
          summary: "{{unknown_name}}",
          layers: ["{{unknown_name}}"],
          unlock: { all: [] },
          offer: { any: [] },
        },
      ],
    }
    const preview = (stage: "narrate" | "lookup" | "record", pin?: string) =>
      view(card, player, { greeting: 0, stage, pin, lore: true, note: "继续" })
    const listed = section(preview("lookup"), "lore")!
    assert.match(listed, /quiet  layer 1\/1  in the index/)
    assert.doesNotMatch(listed, /manual[^\n]*in the index|auto[^\n]*in the index/)
    // the card's entry with an open hole stays, the hole as written (names.ts)
    assert.match(listed, /missing  layer 1\/1  in the index\n {4}\{\{unknown_name\}\}/)
    assert.doesNotMatch(preview("narrate").doc.map(text).join("\n"), /PLAYER ONLY/)
    assert.doesNotMatch(preview("record", "manual").doc.map(text).join("\n"), /PLAYER ONLY/)
    const runtime = makeSession({
      card,
      rows: () => player,
      model,
      runCodeModeEffect: bunRunCodeModeEffect,
    })
    calls.clear()
    await Effect.runPromise(
      Stream.runForEach(
        runtime.perform({
          kind: "advance",
          parent: laid(runtime, card.greetings[0]).node!.id,
          input: {
            text: "",
            note: "继续",
            invoke: [ResourceId.make("card:manual")],
          },
        }),
        (e) =>
          Effect.sync(() => {
            if (e.kind === "call" && !e.product) calls.set(e.phase, e.msgs)
          }),
      ),
    )
    const clue = /The seal is broken\./
    assert.doesNotMatch(preview("narrate").doc.map(text).join("\n"), clue)
    assert.match(preview("narrate", "manual").doc.map(text).join("\n"), clue)
    assert.match(sent("narrate").join("\n"), clue)
    assert.deepEqual(sent("lookup"), preview("lookup", "manual").doc.map(text))
    assert.deepEqual(sent("record").slice(0, -1), preview("record", "manual").doc.map(text).slice(0, -1))
    for (const stage of ["lookup", "narrate", "record"] as const) {
      const stateText = preview(stage).doc.map(text).join("\n")
      assert.match(stateText, /"place":\s*"inn"/)
      assert.ok(sent(stage).join("\n").includes('"place": "inn"') || sent(stage).join("\n").includes('"place":"inn"'))
    }
  }
  // a hat worn on the view (#220, #221): its delivery tool printed, and under its wrap the description with the context
  {
    const hat: Omit<Hat, "id"> = {
      name: "Wrap",
      deliver: "tool",
      wrap: true,
      tool: { name: "actual_content" },
      narrate: { lead: [{ role: "system", text: "SHELL" }] },
    }
    const v = view(yandao, player, { hat: { id: HatId.make("w"), ...hat } })
    assert.deepEqual(
      v.doc.map((m) => m.role),
      ["system", "user"],
    )
    assert.match(
      v.text,
      /── delivery tool actual_content, wrapping \d+ messages \(prefix cache off\) ──\ndescription:\nDeliver the complete scene narration\.\n\n<message role="system">/,
    )
    assert.match(v.text, /text parameter: The full reply, nothing omitted\./)
    const hatFile = join(mkdtempSync(join(tmpdir(), "hat-")), "wrap.hat.json")
    writeFileSync(hatFile, JSON.stringify(hat))
    const shown = await run("view", cardFile("yandao").pathname, "--hat", hatFile)
    assert.equal(shown.exitCode, 0, shown.stderr)
    assert.match(shown.stdout, /── delivery tool actual_content, wrapping/)
    writeFileSync(hatFile, JSON.stringify({ ...hat, tool: { name: "no spaces allowed" } }))
    const badHat = await run("view", cardFile("yandao").pathname, "--hat", hatFile)
    assert.equal(badHat.exitCode, 1)
    assert.match(badHat.stderr, /is not one every model accepts/)
  }
  // `view --views` on the shipped sample 渡口: the opening by default, a scenario's step, JSON, the page.
  {
    const ferry = new URL("../../../samples/ferry/ferry.yaml", import.meta.url).pathname
    const opening = await run("view", ferry, "--views")
    assert.equal(opening.exitCode, 0, opening.stderr)
    assert.match(
      opening.stdout,
      /^ferry at \{"潮位":1,"天气":"晴","boat":\{"aboard":false,"moor":"岸边"\}\}, opening 0 \(node 0\)\n/,
    )
    assert.match(opening.stdout, /\nferry_hud \(沧江渡口风物栏\) \[inline\/latest, height 124px\]: mounted$/m)
    // each view's place and resolved box: a side dock (no residency), a per-turn box waiting for its theater
    const hut = await run(
      "view",
      new URL("../../../skills/card-author/examples/status-view.yaml", import.meta.url).pathname,
      "--views",
    )
    assert.equal(hut.exitCode, 0, hut.stderr)
    assert.match(hut.stdout, /\nhud \(小屋状态\) \[side dock, width 300px, weight 1\]: mounted consumes=\[options\]\n/)
    assert.match(hut.stdout, /\nradio \(电台\) \[inline\/turn, height 168px\]: not mounted \(turn-nothing\)$/m)
    // the second opening and a field set on it, as the player's 改数值 would
    const rain = await run("view", ferry, "--views", "--greeting", "1", "--state", "潮位=3")
    assert.match(rain.stdout, /^ferry at \{"潮位":3,"天气":"雨","boat":\{"aboard":false,"moor":"岸边"\}\}, opening 1/)
    // a scenario: the state after its turns; --step reads an earlier node
    const dir = mkdtempSync(join(tmpdir(), "views-"))
    const scenario = join(dir, "ferry.scenario.yaml")
    writeFileSync(
      scenario,
      Bun.YAML.stringify({
        greeting: 0,
        steps: [
          { text: "等潮" },
          { text: "上船", replies: { record: [{ state: { 潮位: 2, boat: { aboard: true, moor: "江心" } } }] } },
        ],
      }),
    )
    const played = await run("view", ferry, "--views", "--scenario", scenario)
    assert.equal(played.exitCode, 0, played.stderr)
    assert.match(played.stdout, /after scenario step 2 of 2 \(node 2\)/)
    assert.match(played.stdout, /"aboard":true/)
    const first = await run("view", ferry, "--views", "--scenario", scenario, "--step", "1")
    assert.match(first.stdout, /after scenario step 1 of 2 \(node 1\)/)
    assert.match(first.stdout, /"aboard":false/)
    // JSON: the same report, stable keys
    const json = JSON.parse((await run("view", ferry, "--views", "--json")).stdout)
    assert.deepEqual(Object.keys(json), ["card", "node", "at", "views", "empty"])
    // before its opening the story is empty, and an inline view waits for a turn
    assert.deepEqual(
      json.empty.map((v: { id: string; mounted: boolean; reason?: string }) => [v.id, v.mounted, v.reason]),
      [["ferry_hud", false, "not-on-empty"]],
    )
    assert.deepEqual(
      json.views.map((v: { id: string; frame: unknown; residency?: string; mounted: boolean; reason?: string }) => [
        v.id,
        v.frame,
        v.residency,
        v.mounted,
        v.reason,
      ]),
      [["ferry_hud", { surface: "inline", height: 124 }, "latest", true, undefined]],
    )
    assert.equal(json.views[0].snapshot.state.boat.moor, "岸边")
    // refusals: stage flags with --views, views flags without it, a step out of range, a greeting with a scenario
    for (const [args, said] of [
      [["--views", "--stage", "record"], /--stage shapes a stage's document/],
      [["--views", "--lore"], /--lore shapes a stage's document/],
      [["--step", "1"], /--step goes with --views/],
      [["--views", "--step", "1"], /--step picks a step of a scenario/],
      [["--views", "--scenario", scenario, "--step", "3"], /--step 3: the scenario has 2 step\(s\)/],
      [["--views", "--scenario", scenario, "--greeting", "1"], /a scenario names its own opening/],
      [["--views", "--greeting", "5"], /--greeting 5: the card has 2 opening\(s\)/],
      [["--views", "--scenario", join(dir, "none.yaml")], /--scenario .*none\.yaml/],
    ] as const) {
      const r = await run("view", ferry, ...args)
      assert.equal(r.exitCode, 1, args.join(" "))
      assert.match(r.stderr, said)
    }
    const noViews = await run("view", cardFile("yandao").pathname, "--views")
    assert.equal(noViews.exitCode, 1)
    assert.match(noViews.stderr, /declares no views/)
  }
  const help = await run("--help")
  assert.equal(help.exitCode, 0)
  assert.match(help.stdout, /SUBCOMMANDS\n {2}init .*\n {2}check .*\n {2}view /)
})

test("card check forwards the pure sandbox to greeting previews when card.logic is present", async () => {
  const checked = await run("check", new URL("../../../samples/life-of-pi/life-of-pi.yaml", import.meta.url).pathname)
  assert.equal(checked.exitCode, 0, checked.stderr)
  assert.match(checked.stdout, /^greeting 0 {2}\{"钟点":7/m)
})

// the commands, as `tavern card` runs them: exit codes and output
const run = (...args: string[]) => runCard(args)

const section = (v: ReturnType<typeof view>, name: string) => v.sections.find((x) => x.name === name)?.text
