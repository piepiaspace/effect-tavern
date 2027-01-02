import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { decodeCard } from "../src/card.ts"
import { PackId } from "../src/ids.ts"
import type { Layer } from "../src/layer.ts"
import { checkPackValue } from "../src/pack-check.ts"
import { view } from "../src/view.ts"
import { checkPack } from "../support/pack.ts"
import { plain } from "../support/rows.ts"
import { runScenario } from "../support/scenario.ts"

const sampleCard = () =>
  decodeCard({
    id: "dock",
    title: "Dock",
    persona: { name: "旅人", text: "站在栈桥边。" },
    fiction: [{ id: "setting", text: "潮水拍打木桩。" }],
    greetings: [{ text: "雾气散开了。" }],
    lore: [
      {
        id: "ledger",
        title: "港务账本",
        summary: "记录往来船只",
        layers: ["封面写着旧港务局。"],
        sections: [{ id: "smuggle", title: "走私页", text: "夹页写着夜航清单。" }],
      },
      {
        id: "muted",
        title: "停用词条",
        enabled: false,
        layers: ["不该出现。"],
      },
    ],
    guard: ["不得替玩家做决定。"],
    lexicon: [{ id: "cliche", pattern: "仿佛.{0,18}?一般", tag: "cliche" }],
  })

const samplePack = (): Layer => ({
  id: PackId.make("noir"),
  name: "冷硬文风",
  entries: [
    {
      id: "voice",
      title: "冷硬笔法",
      text: "短句为主，克制形容词。",
      activation: "always",
      tag: "perspective",
    },
    {
      id: "guide",
      title: "镜头手册",
      summary: "灯光与构图提示",
      text: "先交代视线与光线。",
      access: { model: false, player: true },
      activation: "on_demand",
      residency: "turn",
      sections: [{ id: "rain", title: "雨夜镜头", text: "水洼映出霓虹残影。" }],
    },
    {
      id: "off",
      title: "关闭条目",
      text: "不会生效。",
      enabled: false,
    },
  ],
  names: { city: "雾港" },
})

test("checkPackValue reports valid pack, unfilled holes, and rejects invalid structure in one pass", () => {
  const ok = checkPackValue(
    {
      name: "UI 导出包",
      entries: [{ id: "a", text: "你好 {{user}}，欢迎来到 {{city}}。" }],
    },
    { fallbackId: "exported" },
  )
  assert.equal(ok.id, "exported")
  assert.deepEqual(
    ok.diagnostics.filter((d) => d.level === "error"),
    [],
  )
  assert.deepEqual(ok.holes, ["city"])
  assert.equal(ok.diagnostics.filter((d) => d.rule === "unfilled-name").length, 1)

  const bad = checkPackValue({
    id: "card",
    name: "坏包",
    entries: [
      {
        id: "bad/id",
        text: "正文",
        sections: Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, text: "节" })),
      },
      {
        id: "tail-bad",
        text: "尾部",
        at: "tail",
        activation: "on_demand",
      },
      { id: "p1", text: "一", tag: "perspective", activation: "always" },
      { id: "p2", text: "二", tag: "perspective", activation: "always" },
    ],
    theaters: [{ id: "w", text: "x", when: { all: [] } }],
    names: { user: "禁写" },
  })
  const rules = new Set(bad.diagnostics.filter((d) => d.level === "error").map((d) => d.rule))
  assert.ok(rules.has("pack-id"))
  assert.ok(rules.has("entry"))
  assert.ok(rules.has("palette"))
  assert.ok(rules.has("theater"))
  assert.ok(rules.has("name"))

  const badName = checkPackValue({ id: "x", name: "X", names: { broken: "a\nb" } })
  assert.ok(badName.diagnostics.some((d) => d.level === "error" && d.path === "names.broken"))

  const dupJudge = checkPackValue({
    id: "x",
    name: "X",
    polish: {
      judges: [
        { id: "j", label: "一", judge: "判据一" },
        { id: "j", label: "二", judge: "判据二" },
      ],
    },
  })
  assert.ok(dupJudge.diagnostics.some((d) => d.rule === "asset-id" && d.path === "polish.judges[1].id"))

  const unsafeLex = checkPackValue({
    id: "x",
    name: "X",
    lexicon: [{ id: "redos", pattern: "(a+)+$" }],
  })
  const lexDiag = unsafeLex.diagnostics.find((d) => d.rule === "lexicon-pattern")
  assert.ok(lexDiag)
  assert.equal(lexDiag.level, "error")
  assert.equal(lexDiag.path, "lexicon[0].pattern")
  assert.match(lexDiag.message, /unsafe regular expression/i)
})

test("checkPack parses YAML, flow-style YAML, JSON packs and preserves raw ID uniqueness", () => {
  const yaml = `
id: dusk
name: 黄昏包
entries:
  - id: tone
    text: 保持低饱和度描写。
    activation: always
`
  const r = checkPack(yaml)
  assert.equal(r.id, "dusk")
  assert.equal(r.diagnostics.filter((d) => d.level === "error").length, 0)
  assert.equal(r.counts.enabledEntries, 1)

  const flow = checkPack("{id: p, name: Sample, entries: [{id: 'A', text: 'x'}, {id: ' A ', text: 'y'}]}")
  assert.equal(flow.id, "p")
  assert.deepEqual(
    flow.diagnostics.filter((d) => d.level === "error"),
    [],
  )
})

test("view supports pack/plain, polish stage, input/note, pin section unlock, and omitted trace", () => {
  const card = sampleCard()
  const pack = samplePack()

  const narrateWithPack = view(card, { pack }, { input: "推开木门", note: "放慢节奏" })
  assert.ok(narrateWithPack.text.includes("冷硬笔法"))
  assert.ok(narrateWithPack.omitted.some((o) => o.id === "off" && o.reason === "disabled"))
  assert.ok(narrateWithPack.omitted.some((o) => o.id === "muted" && o.reason === "disabled"))
  assert.ok(narrateWithPack.text.includes("── omitted ──"))
  assert.ok(narrateWithPack.text.includes("推开木门"))
  assert.ok(narrateWithPack.text.includes("放慢节奏"))

  const narratePlain = view(card, plain)
  assert.ok(!narratePlain.text.includes("冷硬笔法"))

  const polishView = view(card, { pack }, { stage: "polish", prose: "灯火仿佛梦境一般摇晃。" })
  assert.ok(polishView.text.includes("<standing_context>"))
  assert.ok(polishView.text.includes("<target"))
  assert.ok(polishView.text.includes("<guide>"))
  assert.ok(polishView.text.includes("- cliche:"))

  const execution = { polish: "agent", narrate: "agent" } as const
  const polishAgent = view(card, { pack }, { execution, stage: "polish", prose: "灯火仿佛梦境一般摇晃。" })
  assert.match(polishAgent.text, /Call commit/)
  assert.doesNotMatch(polishAgent.text, /plain text alone/)
  assert.match(view(card, { pack }, { execution }).text, /deliver tool/)

  const lookupPinned = view(card, { pack }, { stage: "lookup", pin: "pack:noir/guide", input: "雨夜镜头" })
  assert.ok(lookupPinned.text.includes("pack:noir/guide#rain"))

  // Note-only lookup uses `input || note` with name expansion on large catalogs (> 256 resources).
  const bigPack: Layer = {
    id: PackId.make("big"),
    name: "Big",
    names: { target: "needle-word" },
    entries: [
      ...Array.from({ length: 260 }, (_, i) => ({ id: `e${i}`, title: `Entry ${i}`, text: `Body ${i}` })),
      { id: "hit", title: "needle-word", summary: "needle-word cue", text: "Found." },
    ],
  }
  const noteLookup = view(card, { pack: bigPack }, { stage: "lookup", note: "{{target}}" })
  assert.ok(noteLookup.text.includes("pack:big/hit"))
})

test("runScenario supports mounting a writing pack and asserting delivered & cross-turn resident resource IDs", async () => {
  const card = sampleCard()
  const pack: Layer = {
    ...samplePack(),
    entries: [
      ...(samplePack().entries ?? []),
      {
        id: "oath",
        title: "誓约",
        text: "永不背弃约定。",
        access: { model: true, player: true },
        activation: "on_demand",
        residency: "permanent",
      },
    ],
  }

  const results = await runScenario(
    card,
    {
      steps: [
        {
          text: "翻看镜头手册并查看雨夜镜头",
          invoke: ["pack:noir/guide", "pack:noir/oath"],
          replies: {
            lookup: [{ read: ["pack:noir/guide#rain", "card:ledger#smuggle"] }],
            narrate: ["雨点打在栈桥上，账本夹页露了出来。"],
          },
          expect: {
            delivered: [
              "pack:noir/guide",
              "pack:noir/oath",
              "pack:noir/guide#rain",
              "card:ledger",
              "card:ledger#smuggle",
            ],
            resident: ["pack:noir/oath", "card:ledger", "card:ledger#smuggle"],
            proseStatus: "generated",
          },
        },
        {
          text: "继续前行",
          replies: {
            narrate: ["你沿着木栈桥走向灯塔。"],
          },
          expect: {
            delivered: [],
            resident: ["pack:noir/oath", "card:ledger", "card:ledger#smuggle"],
            proseStatus: "generated",
          },
        },
      ],
    },
    { pack },
  )
  assert.equal(results.length, 2)
  assert.deepEqual(results[1].delivered, [])
  assert.deepEqual(results[1].resident, ["pack:noir/oath", "card:ledger", "card:ledger#smuggle"])
})
