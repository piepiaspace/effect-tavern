import { test } from "vite-plus/test"
import { PackId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
// The Writing page's and pack workbench's pure parts: the switch table against the sentences it compiles to, the
// lexicon file format, prompt projection, and proper-noun holes over `Layer` and `Local`.
import { type Layer } from "@effect-tavern/runtime/src/layer.ts"
import assert from "node:assert/strict"
import { caretOf, draftOfFormat, draftOfSnippet, emptyDraft, formatOf, snippetOf } from "../src/inserts.ts"
import {
  cleanJudge,
  cleanLex,
  cleanPolish,
  formatMax,
  mergeLexicon,
  parseLexicon,
  parseMax,
  serializeLexicon,
} from "../src/lexicon.ts"
import {
  cardNameKeys,
  cleanEntrySlug,
  cleanReferenceEntry,
  entryModeOf,
  editedProduct,
  layerOf,
  packHoles,
  productKind,
  promptsOf,
  serializePack,
  type PromptItem,
  type ReferenceEntry,
  withPackName,
} from "../src/pack.ts"
// Same pattern and display name remain independent assets.
const entries = [
  { id: "a", pattern: "像", max: 1, enabled: false },
  { id: "b", pattern: "像" },
]
test("Only the effective persona supplies `user`; other names remain editable", () => {
  assert.deepEqual(parseLexicon(serializeLexicon(entries)), { entries })
  assert.ok("error" in parseLexicon(serializeLexicon([entries[0], entries[0]])))
  assert.ok("error" in parseLexicon("nope"))
  const copied = mergeLexicon(entries, entries)
  assert.equal(copied.length, 4)
  assert.equal(new Set(copied.map((e) => e.id)).size, 4)
  assert.deepEqual(cleanLex({ id: "a", pattern: " 像 ", hint: " " }), { id: "a", pattern: "像" })
  assert.deepEqual(formatOf(draftOfFormat(fmt)), fmt)
  assert.deepEqual(snippetOf(draftOfSnippet(snip)), snip)
  assert.equal(formatOf(emptyDraft(false)), undefined)
  assert.equal(snippetOf(emptyDraft(true)), undefined)
  assert.equal(caretOf(fmt), "「」")
  const samplePack: Layer = {
    id: PackId.make("wuxia-pack"),
    name: "古风江湖",
    entries: [
      { id: "f1", text: "多写{{char_place}}风物", activation: "always" },
      { id: "竹叶青", text: "烈酒" },
    ],
    lexicon: [{ id: "l", pattern: "眸子", hint: "眼睛" }],
    products: [
      {
        id: ProductId.make("reading"),
        role: "theater",
        shape: { kind: "text" },
        label: "阅读体",
        text: "{{char}}与{{user}}观影",
        on: false,
      },
    ],
    snippets: [{ id: "s", name: "重逢", text: "{{char1}}见{{char2}}" }],
    names: { extra_key: "默认" },
  }
  // Only the effective persona supplies `user`; other names remain editable.
  assert.deepEqual(packHoles(samplePack), ["char_place", "char", "char1", "char2", "extra_key"])
  assert.deepEqual(packHoles({ names: { user: "林默" } }), [])
  const pNamed = withPackName(samplePack, "char_place", " 临安 ")
  assert.deepEqual(pNamed.names, { extra_key: "默认", char_place: "临安" })
  assert.deepEqual(withPackName(withPackName(pNamed, "char_place", ""), "extra_key", "").names, undefined)
  assert.deepEqual(cardNameKeys(["char", "user", "char2"], { char: "伴星", char_place: "新艾利都" }), [
    "char",
    "char2",
    "char_place",
  ])
})

const fmt = { id: "f", label: "「」", text: "「", after: "」" }

const snip = { id: "s", name: "继续", text: "继续", note: true }

test("one order whether a key is filled or not: a field does not move when its name is typed", () => {
  assert.deepEqual(cardNameKeys(["npc"], { place: "临安" }), cardNameKeys(["place", "npc"], {}))
  assert.deepEqual(cardNameKeys([], { user: "林默", char: "伴星" }), ["char"])
  assert.deepEqual(cardNameKeys(undefined, undefined), [])
  const declaredProducts = [
    {
      id: ProductId.make("p-composer"),
      label: "行动选项",
      role: "theater" as const,
      surface: "composer" as const,
      shape: { kind: "list" as const, max: 4 },
      on: true,
      text: "Four inputs that could come next.",
    },
    {
      id: ProductId.make("p-chronicle"),
      role: "chronicle" as const,
      shape: { kind: "text" as const },
      fold: "append" as const,
      feed: true,
      text: "Record what settled.",
    },
    {
      id: ProductId.make("p-theater"),
      role: "theater" as const,
      surface: "theater" as const,
      shape: { kind: "text" as const },
      text: "Aside.",
    },
  ]
  assert.deepEqual(
    declaredProducts.map((p) => [p.id, productKind(p)]),
    [
      ["p-composer", "composer"],
      ["p-chronicle", "chronicle"],
      ["p-theater", "theater"],
    ],
  )
  for (const item of declaredProducts) {
    const edited = editedProduct(item, {
      id: item.id,
      isNew: false,
      kind: productKind(item),
      label: "Updated",
      text: item.text,
      trigger: "turn",
    })
    assert.deepEqual(edited.shape, item.shape)
    assert.equal(edited.label, "Updated")
    assert.equal(edited.id, item.id)
  }
  // an export carries neither the id nor the install's default mark
  assert.deepEqual(JSON.parse(serializePack({ id: PackId.make("starter"), name: "N", default: true })), { name: "N" })
  // reference entries: reading mode transitions, front matter + section cleaning, and hole extraction
  assert.equal(entryModeOf({}), "auto")
  assert.equal(entryModeOf({ access: { model: false, player: true }, activation: "on_demand" }), "manual")
  assert.equal(entryModeOf({ activation: "always" }), "always")
  assert.equal(cleanEntrySlug("  noir/voice#shot  "), "noir-voice-shot")
  const cleanedRef = cleanReferenceEntry(
    {
      ...baseRef,
      sections: [
        { id: "subtext#1", title: " 潜台词 ", text: "停顿与动作" },
        { id: "subtext#1", title: "重复标识", text: "器物支点" },
        { id: "empty", title: "空节", text: "   " },
      ],
    },
    "ref-1",
  )!
  assert.equal(cleanedRef.id, "director-blocking-1")
  assert.equal(cleanedRef.title, "场面调度")
  assert.equal(cleanedRef.summary, "对手戏潜台词")
  assert.deepEqual(cleanedRef.sections, [
    { id: "subtext-1", title: "潜台词", text: "停顿与动作" },
    { id: "subtext-1-2", title: "重复标识", text: "器物支点" },
  ])
  assert.deepEqual(
    packHoles({
      entries: [
        {
          id: "ref",
          title: "{{char}}特写",
          summary: "适用于{{user}}试探时",
          text: "正文",
          sections: [{ id: "s1", title: "{{ally}}登场", text: "{{place}}夜景" }],
        },
      ],
    }),
    ["char", "ally", "place"],
  )
  // unified prompts projection (`promptsOf` <-> `layerOf`): lossless round-trip, zero drift on untouched items,
  // tail positioning, sections, and blank draft dropping
  const seedPack: Layer & { default: true } = {
    id: PackId.make("seed"),
    name: "种子写作包",
    default: true,
    entries: [
      { id: "language", title: "语言", text: "使用现代中文写作。", activation: "always" },
      { id: "pacing", title: "节奏", text: "留白克制。", activation: "always" },
    ],
    products: declaredProducts,
    lexicon: [{ id: "l", pattern: "指节*白", hint: "套路微表情" }],
  }
  const seedItems = promptsOf(seedPack)
  assert.equal(seedItems.length, 2)
  assert.equal(seedItems[0].title, "语言")
  assert.equal(seedItems[0].position, "head")
  assert.equal(seedItems[1].title, "节奏")
  assert.equal(seedItems[1].position, "head")
  assert.equal(JSON.stringify(layerOf(seedPack, seedItems)), JSON.stringify(seedPack))
  // toggling enabled on item 0 leaves item 1 byte-identical
  const toggledSeed = layerOf(
    seedPack,
    seedItems.map((x, i) => (i === 0 ? { ...x, enabled: false } : x)),
  )
  assert.equal(toggledSeed.entries?.[0].enabled, false)
  assert.deepEqual(toggledSeed.entries?.[1], seedPack.entries![1])
  // editing text or adding a section stays in `entries` with the same id
  const withSection = layerOf(
    seedPack,
    seedItems.map((x, i) => (i === 1 ? { ...x, sections: [{ id: "sec-1", title: "示例", body: "停顿两拍。" }] } : x)),
  )
  assert.equal(withSection.entries?.length, 2)
  assert.equal(withSection.entries?.[1].id, "pacing")
  assert.equal(withSection.entries?.[1].activation, "always")
  assert.deepEqual(withSection.entries?.[1].sections, [{ id: "sec-1", title: "示例", text: "停顿两拍。" }])
})

const baseRef: ReferenceEntry = {
  id: "director/blocking#1",
  title: "  场面调度  ",
  summary: "  对手戏潜台词  ",
  text: "总纲正文",
}

test('blank new draft is dropped; auto playerAccess persists; tail entry lands in entries with `at: "tail"`', () => {
  const customPack: Layer = { id: PackId.make("p-custom"), name: "自定义包" }
  const writtenCustom = layerOf(customPack, newItems)
  assert.deepEqual(writtenCustom.entries, [
    {
      id: "prompt-auto-no-player",
      title: "雨夜光影",
      summary: "雨夜触发",
      text: "写湿冷空气与灯晕",
      access: { model: true, player: false },
      activation: "on_demand",
      residency: "window",
    },
    {
      id: "prompt-tail",
      title: "收束提醒",
      text: "留出互动支点",
      at: "tail",
      access: { model: true, player: false },
      activation: "always",
      residency: "window",
      enabled: false,
    },
  ])
  // round-trip writtenCustom back through promptsOf -> layerOf is zero-drift
  assert.equal(JSON.stringify(layerOf(writtenCustom, promptsOf(writtenCustom))), JSON.stringify(writtenCustom))
  // switching a tail entry back to head clears `at`
  const backToHead = layerOf(
    writtenCustom,
    promptsOf(writtenCustom).map((x) => (x.position === "tail" ? { ...x, position: "head" } : x)),
  )
  assert.equal(
    backToHead.entries?.some((e) => e.at === "tail"),
    false,
  )
  assert.ok(backToHead.entries?.some((e) => e.text === "留出互动支点" && e.activation === "always"))
})

const newItems: PromptItem[] = [
  {
    id: "prompt-blank",
    title: "未完成草稿",
    body: "   ",
    enabled: true,
    mode: "always",
    hint: "",
    position: "head",
    residency: "window",
    playerAccess: false,
    sections: [],
  },
  {
    id: "prompt-auto-no-player",
    title: "雨夜光影",
    body: "写湿冷空气与灯晕",
    enabled: true,
    mode: "auto",
    hint: "雨夜触发",
    position: "head",
    residency: "window",
    playerAccess: false,
    sections: [],
  },
  {
    id: "prompt-tail",
    title: "收束提醒",
    body: "留出互动支点",
    enabled: false,
    mode: "always",
    hint: "",
    position: "tail",
    residency: "window",
    playerAccess: false,
    sections: [],
  },
]

test("duplicate tail titles in the same pack receive unique IDs", () => {
  const dupTailPack = layerOf<Layer>({ id: PackId.make("p-tail"), name: "末尾去重" }, [
    {
      id: "prompt-t1",
      title: "收束提醒",
      body: "第一条末尾提醒",
      enabled: true,
      mode: "always",
      hint: "",
      position: "tail",
      residency: "window",
      playerAccess: false,
      sections: [],
    },
    {
      id: "prompt-t2",
      title: "收束提醒",
      body: "第二条末尾提醒",
      enabled: true,
      mode: "always",
      hint: "",
      position: "tail",
      residency: "window",
      playerAccess: false,
      sections: [],
    },
  ])
  assert.deepEqual(
    dupTailPack.entries?.map((e) => e.id),
    ["prompt-t1", "prompt-t2"],
  )
})

test("judge (#314): kept on an on_demand entry and an automatic theater, dropped where it cannot apply", () => {
  const entry = { id: "e", text: "T", judge: " 当试探时 " }
  assert.equal(cleanReferenceEntry(entry, "x")?.judge, "当试探时")
  assert.equal(cleanReferenceEntry({ ...entry, activation: "always" }, "x")?.judge, undefined)
  assert.equal(cleanReferenceEntry({ ...entry, access: { model: false, player: true } }, "x")?.judge, undefined)
  const [item] = promptsOf({ id: PackId.make("p"), name: "P", entries: [{ id: "e", text: "T", judge: "J" }] })
  assert.equal(item.judge, "J")
  const changed = layerOf<Layer>({ id: PackId.make("p"), name: "P" }, [{ ...item, judge: "K", from: undefined }])
  assert.equal(changed.entries?.[0].judge, "K")
  const theater = { id: ProductId.make("t"), role: "theater" as const, shape: { kind: "text" as const }, text: "T" }
  const draft = { id: theater.id, isNew: false, kind: "theater" as const, label: "T", text: "T", judge: "J" }
  assert.equal(editedProduct(theater, { ...draft, trigger: "turn" }).judge, "J")
  assert.equal(editedProduct({ ...theater, judge: "J" }, { ...draft, trigger: "demand" }).judge, undefined)
})

test("polish helpers: parseMax/formatMax, cleanJudge and cleanPolish normalize cleanly", () => {
  assert.equal(parseMax(""), undefined)
  assert.equal(parseMax("   "), undefined)
  assert.equal(parseMax("0"), undefined)
  assert.equal(parseMax("-2"), undefined)
  assert.equal(parseMax("abc"), undefined)
  assert.equal(parseMax("1.5"), 1.5)
  assert.equal(parseMax(" 2 "), 2)
  assert.equal(formatMax(undefined), "")
  assert.equal(formatMax(0), "")
  assert.equal(formatMax(1.5), "1.5")

  assert.deepEqual(cleanJudge({ id: "j1", label: " 结尾钩子 ", judge: " 检查结尾 ", scope: "tail", enabled: true }), {
    id: "j1",
    label: "结尾钩子",
    judge: "检查结尾",
    scope: "tail",
  })
  assert.deepEqual(cleanJudge({ id: "j2", label: " 越权 ", judge: " 替玩家定论 ", enabled: false }), {
    id: "j2",
    label: "越权",
    judge: "替玩家定论",
    enabled: false,
  })
  assert.equal(cleanPolish(undefined), undefined)
  assert.deepEqual(cleanPolish({ echo: false, judges: [] }), { echo: false })
  assert.deepEqual(cleanPolish({ echo: false, judges: [{ id: "j", label: " ", judge: " " }] }), { echo: false })
  assert.deepEqual(cleanPolish({ echo: true, judges: [] }), { echo: true })
  assert.equal(cleanPolish({ judges: [] }), undefined)
  assert.deepEqual(
    cleanPolish({
      echo: false,
      judges: [
        { id: "j1", label: " 钩子 ", judge: " 检查 ", scope: "tail" },
        { id: "j2", label: " ", judge: " " },
      ],
    }),
    { echo: false, judges: [{ id: "j1", label: "钩子", judge: "检查", scope: "tail" }] },
  )
})
