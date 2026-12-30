import { test } from "vite-plus/test"
import { CardId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
// The workshop's reading of a card and its way back (src/manuscript.ts): every fixture card comes back byte-for-byte
// untouched, Tab 1 edits title/summary/player character/persona/greetings losslessly, and Tab 2 shares PromptsTab(source="card")
// over card.fiction and card.lore.
import { resolve } from "@effect-tavern/runtime/src/layer.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Theater } from "@effect-tavern/runtime/src/theater.ts"
import { cardNames, loadCard } from "../../runtime/test/cards/index.ts"
import assert from "node:assert/strict"
import {
  added,
  cardHoles,
  cardOf,
  manuscriptOf,
  manuscriptTab,
  renameCardName,
  same,
  validNameKey,
  withCardName,
  type Manuscript,
} from "../src/manuscript.ts"
import {
  awaitsGate,
  productWiring,
  promptWiring,
  editedProduct,
  groupedRows,
  isBoundProduct,
  isWiredProduct,
  productKind,
  productMode,
  shelfOf,
  setConditional,
  setPromptMode,
  type ProductEditDraft,
  type PromptItem,
} from "../src/pack.ts"

const errors = (card: Card) => validateCard(card).diagnostics.filter((d) => d.level === "error")
const blank: Card = {
  id: CardId.make("card-1"),
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
}

const illustrated: Card = { ...blank, views: [{ id: ProductId.make("hud"), html: "<span></span>" }] }
test("views come back unchanged from the manuscript", () => {
  assert.deepEqual(cardOf(illustrated, manuscriptOf(illustrated)).views, illustrated.views)
})

test("the card's pipeline is read and written whole; a pipeline that declares nothing is none", () => {
  const piped: Card = { ...blank, pipeline: { record: false, dream: false } }
  const m = manuscriptOf(piped)
  assert.deepEqual(m.pipeline, { record: false, dream: false })
  assert.ok(same(cardOf(piped, m), piped))
  assert.deepEqual(cardOf(piped, { ...m, pipeline: { record: false } }).pipeline, { record: false })
  const { pipeline: _, ...bare } = m
  assert.ok(!("pipeline" in cardOf(piped, bare)))
  assert.deepEqual(cardOf(blank, { ...manuscriptOf(blank), pipeline: { offstage: false } }).pipeline, {
    offstage: false,
  })
})

test("A card made elsewhere, opened and not touched: the same card, key for key", async () => {
  // A card made elsewhere, opened and not touched: the same card, key for key, so nothing is saved for the opening of it.
  for (const name of cardNames) {
    const card = await loadCard(name)
    const m = manuscriptOf(card)
    assert.equal(JSON.stringify(cardOf(card, m)), JSON.stringify(card), name)
  }
})

test("Untouched padded or empty strings stay verbatim until edited", () => {
  const loose: Card = {
    ...blank,
    title: " 雨夜 ",
    summary: "",
    fiction: [
      { id: "a", label: "", text: "甲。" },
      { id: "b", label: " 乙 ", text: "乙。" },
    ],
  }
  const m = manuscriptOf(loose)
  assert.ok(same(cardOf(loose, m), loose))
  const tidied = cardOf(loose, {
    ...m,
    title: "雨夜  ",
    prompts: [{ ...m.prompts[0], title: " 甲 " }, m.prompts[1]],
  })
  assert.deepEqual([tidied.title, tidied.summary, tidied.fiction.map((f) => f.label)], ["雨夜", "", ["甲", " 乙 "]])
})

test("Editing either half preserves the other; clearing the last meaningful field removes the slot", () => {
  const card = { ...blank, persona: { text: "  ", name: "阿青" } }
  const m = manuscriptOf(card)
  assert.ok(same(cardOf(card, m), card))
  assert.deepEqual(Object.keys(cardOf(card, { ...m, personaName: "新名字" }).persona), ["text", "name"])
  assert.ok(!("persona" in cardOf(card, { ...m, personaName: "" })))
  const empty = manuscriptOf(blank)
  assert.deepEqual(cardOf(blank, { ...empty, personaText: "剑客" }).persona, { text: "剑客" })
  assert.deepEqual(cardOf(blank, { ...empty, personaName: "阿青" }).persona, { name: "阿青" })
})

test("A new standing entry is visible to background stages unless its author selects narration only", () => {
  let m = manuscriptOf(blank)
  assert.deepEqual(m, {
    title: "",
    summary: "",
    personaName: "",
    personaText: "",
    names: {},
    openings: [],
    prompts: [],
  })
  m = added.opening(m)
  assert.deepEqual(cardOf(blank, m), blank)
  const newStanding: PromptItem = {
    id: "prompt-1",
    title: "盐 帮",
    body: "盐帮是城里最大的帮会。",
    enabled: true,
    mode: "always",
    hint: "",
    position: "head",
    residency: "window",
    playerAccess: false,
    sections: [],
  }
  const newAuto: PromptItem = {
    id: "prompt-2",
    title: "密道",
    body: "旧码头的暗渠通向城外。",
    enabled: true,
    mode: "auto",
    hint: "提到退路时",
    position: "head",
    residency: "window",
    playerAccess: false,
    sections: [],
  }
  const typed: Manuscript = {
    ...m,
    title: " 雨夜 ",
    summary: "",
    personaName: " 阿客 ",
    personaText: " 初来乍到的客商 ",
    names: { char: " 裴青舟 " },
    openings: [{ ...m.openings[0], text: "{{char}}推开了门。" }],
    prompts: [newStanding, newAuto],
  }
  const card = cardOf(blank, typed)
  assert.deepEqual(card, {
    ...blank,
    title: "雨夜",
    persona: { name: "阿客", text: "初来乍到的客商" },
    names: { char: "裴青舟" },
    fiction: [],
    greetings: [{ text: "{{char}}推开了门。" }],
    lore: [
      {
        id: "prompt-1",
        title: "盐 帮",
        text: newStanding.body,
        access: { model: true, player: false },
        activation: "always",
        residency: "window",
      },
      {
        id: "prompt-2",
        title: "密道",
        summary: "提到退路时",
        text: "旧码头的暗渠通向城外。",
        access: { model: true, player: false },
        activation: "on_demand",
        residency: "window",
      },
    ],
  })
  assert.deepEqual(cardHoles(manuscriptOf(card)), ["char"])
  assert.deepEqual(withCardName(manuscriptOf(card), "user", "").names, { char: "裴青舟" })
  assert.deepEqual(errors(card), [])
  assert.ok(same(cardOf(blank, typed), card))
  const again = manuscriptOf(card)
  assert.ok(same(cardOf(card, again), card))

  const withPersonaHole = cardOf(card, {
    ...again,
    personaText: "初来乍到的{{mentor}}门徒",
    openings: [{ ...again.openings[0], text: "{{char}}望向{{user}}。" }],
  })
  assert.deepEqual(cardHoles(manuscriptOf(withPersonaHole), withPersonaHole), ["mentor", "char"])

  assert.ok(resolve(card, {}).standing.some((m) => m.text === newStanding.body))
  const asTail = cardOf(card, {
    ...again,
    prompts: [{ ...again.prompts[0], narrationOnly: true, position: "tail" }, again.prompts[1]],
  })
  assert.deepEqual(asTail.fiction, [{ id: "prompt-1", label: "盐 帮", text: "盐帮是城里最大的帮会。", at: "tail" }])
  assert.equal(asTail.lore.length, 1)
  assert.ok(!resolve(asTail, {}).standing.some((m) => m.text === newStanding.body))
  const reread = manuscriptOf(asTail)
  const shared = cardOf(asTail, {
    ...reread,
    prompts: [{ ...reread.prompts[0], narrationOnly: false, position: "head" }, reread.prompts[1]],
  })
  assert.deepEqual(shared, card)

  // Adding a section or switching plain fiction to auto promotes it into `card.lore`
  const promoted = cardOf(asTail, {
    ...reread,
    prompts: [
      {
        ...reread.prompts[0],
        position: "head",
        mode: "auto",
        hint: "涉及盐帮时",
        sections: [{ id: "sec-1", title: "帮规", body: "不得私贩。" }],
      },
      again.prompts[1],
    ],
  })
  assert.equal(promoted.fiction.length, 0)
  assert.equal(promoted.lore.length, 2)
  assert.equal(promoted.lore[0].id, "prompt-1")
  assert.equal(promoted.lore[0].activation, "on_demand")
  assert.equal(promoted.lore[0].access?.player, false)
  assert.deepEqual(promoted.lore[0].sections, [{ id: "sec-1", title: "帮规", text: "不得私贩。" }])
  assert.deepEqual(errors(promoted), [])
})

// Hidden on_demand card lore: editing ONLY the title keeps `access.player === false` (never leaks into player `/` menu).
test("Hidden on_demand card lore: editing ONLY the title keeps `access.player === false`", () => {
  const secretCard: Card = {
    ...blank,
    lore: [{ id: "secret", title: "密信", text: "真相藏在书房暗格里。" }],
  }
  const m = manuscriptOf(secretCard)
  assert.equal(m.prompts[0].mode, "auto")
  assert.equal(m.prompts[0].playerAccess, false)
  const renamed = cardOf(secretCard, {
    ...m,
    prompts: [{ ...m.prompts[0], title: "一封密信" }],
  })
  assert.equal(renamed.lore[0].title, "一封密信")
  assert.equal(renamed.lore[0].access?.player, false)
  assert.deepEqual(errors(renamed), [])
})

// Unset explicit `title` on `card.lore` stays empty so editing body/switch never solidifies an English `id` into `title`.
test("Unset explicit `title` on `card.lore` stays empty so editing body/switch never solidifies an English `id` in", () => {
  const untitledLore: Card = {
    ...blank,
    lore: [{ id: "kokuhaku", text: "告白的秘密。" }],
  }
  const m = manuscriptOf(untitledLore)
  assert.equal(m.prompts[0].title, "")
  const toggled = cardOf(untitledLore, {
    ...m,
    prompts: [{ ...m.prompts[0], enabled: false }],
  })
  assert.equal(toggled.lore[0].title, undefined)
  assert.equal(toggled.lore[0].id, "kokuhaku")
  assert.equal(toggled.lore[0].enabled, false)
})

test("Promoted fiction colliding with an edited existing lore entry yields to the existing lore ID (`<id>-2`)", () => {
  const collision: Card = {
    ...blank,
    fiction: [{ id: "dup", text: "叙事条目" }],
    lore: [{ id: "dup", text: "原有词条" }],
  }
  const m = manuscriptOf(collision)
  const resolved = cardOf(collision, {
    ...m,
    prompts: [
      { ...m.prompts[0], mode: "auto" },
      { ...m.prompts[1], body: "原有词条已改" },
    ],
  })
  assert.deepEqual(
    resolved.lore.map((e) => [e.id, e.text]),
    [
      ["dup-2", "叙事条目"],
      ["dup", "原有词条已改"],
    ],
  )
})

// Constrained fiction (`when` / dialogue `role`), multi-layer lore (`layers`), gated lore (`unlock` / `offer`), and note/patches openings roundtrip losslessly.
test("Constrained fiction (`when` / dialogue `role`), multi-layer lore (`layers`), gated lore (`unlock` / `offer`)", () => {
  const made: Card = {
    ...blank,
    heading: "mood",
    fiction: [
      { id: "a", text: "甲。" },
      { id: "warm", text: "她笑了。", when: { path: "warmth", op: "gte", value: 5 } },
      { id: "b", label: "乙", text: "乙。", role: "system" },
    ],
    greetings: [
      { note: "从雨里写起。" },
      { text: "门开了。", patches: [{ op: "replace", path: "/warmth", value: 3 }], events: ["门:开"] },
    ],
    state: {
      schema: { type: "object", properties: { warmth: { type: "integer", minimum: 0, maximum: 10 } } },
      initial: { warmth: 0 },
    },
    lore: [
      {
        id: "信",
        layers: ["一封信。", "信是她写的。"],
        unlock: [{ all: [] }, { path: "warmth", op: "gte", value: 8 }],
        offer: { any: [] },
      },
      {
        id: "盐帮",
        text: "盐帮。",
        unlock: { path: "warmth", op: "gte", value: 2 },
        offer: { any: [] },
        residency: "permanent",
      },
    ],
    guard: ["不替玩家说话"],
  }
  const m = manuscriptOf(made)
  assert.ok(same(cardOf(made, m), made))
  assert.equal(m.prompts[3].layers?.length, 2)
  // Editing constrained fiction keeps `when`/`role` and order; editing layered/gated lore keeps `unlock`/`offer`; editing an opening keeps `note` and its effects
  const edited = cardOf(made, {
    ...m,
    openings: [
      { ...m.openings[0], text: "雨夜开场" },
      { ...m.openings[1], text: "门开了，风进来。" },
    ],
    prompts: [
      m.prompts[0],
      { ...m.prompts[1], body: "她微微一笑。" },
      m.prompts[2],
      { ...m.prompts[3], layers: ["一封旧信。", "信是她写的。"], body: "一封旧信。" },
      { ...m.prompts[4], body: "盐帮，城里最大。" },
    ],
  })
  assert.deepEqual(edited.fiction[1], { ...made.fiction[1], text: "她微微一笑。" })
  assert.deepEqual(edited.greetings, [
    { note: "从雨里写起。", text: "雨夜开场" },
    { text: "门开了，风进来。", patches: [{ op: "replace", path: "/warmth", value: 3 }], events: ["门:开"] },
  ])
  assert.deepEqual(edited.lore[0].layers, ["一封旧信。", "信是她写的。"])
  assert.deepEqual(edited.lore[0].unlock, made.lore[0].unlock)
  assert.deepEqual(edited.lore[0].offer, made.lore[0].offer)
  assert.equal(edited.lore[1].text, "盐帮，城里最大。")
  assert.deepEqual(edited.lore[1].unlock, made.lore[1].unlock)
  assert.deepEqual(edited.lore[1].offer, made.lore[1].offer)
  assert.equal(edited.lore[1].residency, "permanent")
})

const gated: Card = {
  ...blank,
  fiction: [
    { id: "town", label: "镇子", text: "盐道上的镇子。" },
    {
      id: "warm",
      label: "暖",
      text: "她笑了。",
      condition: "渐渐熟稔时",
      group: "态度",
      when: { path: "/warmth", op: "gte", value: 5 },
    },
    { id: "wish", label: "醉", text: "她脸红了。", condition: "喝了酒时", group: "态度", when: { any: [] } },
  ],
  state: {
    schema: { type: "object", properties: { warmth: { type: "integer", minimum: 0, maximum: 10 } } },
    initial: { warmth: 0 },
  },
  lore: [
    {
      id: "diary",
      title: "日记",
      summary: "提到旧物时",
      text: "第一页写着日期。",
      condition: "她交出钥匙后",
      group: "旧物",
      unlock: { path: "/warmth", op: "gte", value: 8 },
      offer: { any: [] },
    },
    { id: "salt", title: "盐引", text: "盐引三张。" },
  ],
}
/** The card after one entry was edited as the prompts tab edits it. */
const editing = (card: Card, title: string, change: (item: PromptItem) => void): Card => {
  const m = manuscriptOf(card)
  const prompts = m.prompts.map((p) => {
    if (p.title !== title) return p
    const item = { ...p, sections: [...p.sections] }
    change(item)
    return item
  })
  return cardOf(card, { ...m, prompts })
}

test("A single authored layer stays exclusive of text across edits and gate changes", () => {
  const card = { ...blank, lore: [{ id: "letter", title: "信", layers: ["旧信"] }] }
  const next = editing(card, "信", (p) => {
    p.body = "新信"
    setConditional(p, true, "")
    setPromptMode(p, "auto", "card")
    assert.ok(awaitsGate(p))
  })
  assert.deepEqual(next.lore[0].layers, ["新信"])
  assert.ok(!("text" in next.lore[0]))
  assert.equal(next.lore[0].activation, "on_demand")
  assert.deepEqual(next.lore[0].unlock, { any: [] })
  assert.deepEqual(errors(next), [])
  assert.ok(awaitsGate(manuscriptOf(next).prompts[0]))
})

test("Editing an entry's text or its condition in words keeps its gate, group and offer", () => {
  const body = editing(gated, "日记", (p) => (p.body = "第一页被撕掉了。"))
  assert.deepEqual(body.lore[0], {
    ...gated.lore[0],
    text: "第一页被撕掉了。",
    access: { model: true, player: false },
    activation: "on_demand",
    residency: "window",
  })
  const words = editing(gated, "暖", (p) => (p.condition = "把你当朋友时"))
  assert.deepEqual(words.fiction[1], { ...gated.fiction[1], condition: "把你当朋友时" })
  assert.deepEqual(editing(gated, "暖", (p) => (p.group = undefined)).fiction[1].when, gated.fiction[1].when)
})

test("A wired entry shows the gate the card holds, and one waiting for a gate shows none", () => {
  const { prompts } = manuscriptOf(gated)
  const [, warm, , diary] = prompts
  assert.deepEqual(promptWiring(warm), { when: gated.fiction[1].when })
  assert.deepEqual(promptWiring(diary), { unlock: gated.lore[0].unlock, offer: gated.lore[0].offer })
  assert.deepEqual(prompts.filter(promptWiring), [warm, diary])
  const layered = { ...blank, lore: [{ id: "letter", layers: ["旧信", "新信"] }] }
  assert.equal(promptWiring(manuscriptOf(layered).prompts[0]), undefined)
})

test("A product shows its condition and a shape of its own, and a plain one nothing", () => {
  const plain = { id: ProductId.make("aside"), text: "写一段雨声。" }
  const when = { path: "/warmth", op: "gte" as const, value: 5 }
  const schema = { type: "object", properties: { mood: { type: "string" } } }
  assert.equal(productWiring(plain), undefined)
  assert.equal(
    productWiring({ ...plain, surface: "composer", schema: { type: "array", items: { type: "string" } } }),
    undefined,
  )
  assert.deepEqual(productWiring({ ...plain, when }), { when })
  assert.deepEqual(productWiring({ ...plain, when, schema }), { when, schema })
})

test("A condition put on in the GUI closes the entry's gate; taken off, gate and words go", () => {
  const closed = { any: [] }
  const put = (title: string) =>
    editing(gated, title, (p) => {
      setConditional(p, true, "")
      p.condition = "入夜后"
    })
  const fiction = put("镇子").fiction[0]
  assert.deepEqual([fiction.when, fiction.condition], [closed, "入夜后"])
  const lore = put("盐引").lore[1]
  assert.deepEqual([lore.unlock, lore.condition, lore.activation], [closed, "入夜后", "on_demand"])
  assert.deepEqual(errors(put("盐引")), [])

  const { when: _, condition: __, ...bare } = gated.fiction[2]
  assert.deepEqual(editing(gated, "醉", (p) => setConditional(p, false, "")).fiction[2], bare)
  const back = put("盐引")
  const off = editing(back, "盐引", (p) => setConditional(p, false, ""))
  assert.ok(!("unlock" in off.lore[1]) && !("condition" in off.lore[1]))
})

test("A new conditional entry is fiction behind a closed gate", () => {
  const item: PromptItem = {
    id: "prompt-1",
    title: "烟火",
    body: "河边放起了烟火。",
    enabled: true,
    mode: "always",
    hint: "",
    position: "head",
    residency: "window",
    playerAccess: false,
    sections: [],
  }
  item.narrationOnly = true
  setConditional(item, true, "祭典那晚")
  setConditional(item, true, "")
  assert.equal(item.condition, "祭典那晚")
  setConditional(item, false, "")
  assert.equal(item.narrationOnly, true)
  setConditional(item, true, "祭典那晚")
  setPromptMode(item, "auto", "card")
  assert.equal(item.condition, "祭典那晚")
  assert.equal(shelfOf(item), "conditional")
  setPromptMode(item, "always", "card")
  const m = manuscriptOf(blank)
  assert.deepEqual(cardOf(blank, { ...m, prompts: [item] }), {
    ...blank,
    fiction: [{ id: "prompt-1", label: "烟火", text: "河边放起了烟火。", condition: "祭典那晚", when: { any: [] } }],
  })
})

test("Conditional entries have one shelf, only an unwired wish waits, and a group stands at its first member", () => {
  const { prompts } = manuscriptOf(gated)
  assert.deepEqual(prompts.map(shelfOf), ["always", "conditional", "conditional", "conditional", "auto"])
  assert.deepEqual(
    prompts.filter(awaitsGate).map((p) => p.title),
    ["醉"],
  )
  const [town, warm, wish, diary, salt] = prompts
  assert.deepEqual(
    groupedRows([warm, town, wish, diary, salt]).map((r) => [r.group, r.items.map((i) => i.title)]),
    [
      ["态度", ["暖", "醉"]],
      ["", ["镇子"]],
      ["旧物", ["日记"]],
      ["", ["盐引"]],
    ],
  )
})

test("An opening emptied that was a note's caption keeps its `note`; one that was text alone is removed", () => {
  const noted: Card = { ...blank, greetings: [{ text: "雨。", note: "从雨里写起。" }, { text: "门开了。" }] }
  const m = manuscriptOf(noted)
  const cleared = { ...m, openings: m.openings.map((o) => ({ ...o, text: "" })) }
  assert.deepEqual(cardOf(noted, cleared).greetings, [{ note: "从雨里写起。" }])
  assert.ok(same(cardOf(noted, cleared), cardOf(noted, cleared)))
})

test("An opening's title is read, given, changed and cleared, and leads the key order when new", () => {
  const card: Card = {
    ...blank,
    greetings: [
      { text: "雨。", title: " 第一夜 " },
      { text: "门开了。", events: ["门:开"] },
    ],
  }
  const m = manuscriptOf(card)
  assert.ok(same(cardOf(card, m), card))
  const titled = (...titles: string[]) =>
    cardOf(card, { ...m, openings: m.openings.map((o, i) => ({ ...o, title: titles[i] })) }).greetings
  assert.deepEqual(titled("第二夜", "清晨"), [
    { text: "雨。", title: "第二夜" },
    { title: "清晨", text: "门开了。", events: ["门:开"] },
  ])
  assert.deepEqual(Object.keys(titled("第二夜", "清晨")[1]), ["title", "text", "events"])
  assert.deepEqual(titled("", " "), [{ text: "雨。" }, { text: "门开了。", events: ["门:开"] }])
})

test("Media bindings, catalogs, and bound theaters survive untouched roundtrips and edits", () => {
  const mediaCard: Card = {
    ...blank,
    title: "渡口",
    fiction: [{ id: "cast", label: "人物", text: "老艄公守着渡船。" }],
    greetings: [{ text: "江雾未散。" }],
    catalogs: [
      {
        id: "crossings",
        kind: "image",
        baseUrl: "https://media.tavern.example/ferry/crossings",
        items: [{ id: "misty_pier", label: "渡口薄雾", variants: ["misty-1.webp", "misty-2.webp"] }],
      },
    ],
    theaters: [
      {
        id: ProductId.make("ferry_cg"),
        label: "渡口插图",
        text: "按段落挑出插图",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            properties: { afterParagraph: { type: "integer" }, id: { type: "string", "x-catalog": "crossings" } },
            required: ["afterParagraph", "id"],
          },
        },
      },
    ],
    media: {
      illustrations: [{ theater: "ferry_cg" }],
      portraits: [{ catalog: "crossings", label: "渡口" }],
      gallery: ["crossings"],
    },
  }
  assert.deepEqual(errors(mediaCard), [])
  const m = manuscriptOf(mediaCard)
  assert.ok(same(cardOf(mediaCard, m), mediaCard))
  const edited = cardOf(mediaCard, {
    ...m,
    prompts: [{ ...m.prompts[0], body: "老艄公撑篙离岸。" }],
  })
  assert.deepEqual(errors(edited), [])
  assert.deepEqual(edited.catalogs, mediaCard.catalogs)
  assert.deepEqual(edited.theaters, mediaCard.theaters)
  assert.deepEqual(edited.media, mediaCard.media)
})

test("The shipped `samples/ferry/ferry.yaml` sample card roundtrips key-for-key through the workshop manuscript", async () => {
  const { readFileSync } = await import("node:fs")
  const { resolve } = await import("node:path")
  const { parseCard } = await import("@effect-tavern/runtime/support/author.ts")
  const ferry = validateCard(
    parseCard(readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")),
  ).card!
  const m = manuscriptOf(ferry)
  assert.ok(same(cardOf(ferry, m), ferry))
  assert.deepEqual(errors(cardOf(ferry, m)), [])
})

test("cardHoles(m, card) also scans read-only card fields and state prompts", () => {
  const cardWithMacros: Card = {
    ...blank,
    passages: [{ when: { path: "step", op: "gte", value: 1 }, text: "来到{{town}}。", note: "{{guide}}带路。" }],
    guard: ["不要替{{user}}做决定，也别漏掉{{oath}}。"],
    theaters: [{ id: ProductId.make("note"), label: "记录", text: "记下{{item}}的去向", judge: "{{host}}在场" }],
    state: {
      schema: { type: "object", properties: { oath: { type: "string", "x-prompt": "{{scribe}}守护誓言" } } },
      initial: {},
    },
    views: [{ id: ProductId.make("hud"), html: "<span></span>" }],
  }
  const found = cardHoles(manuscriptOf(cardWithMacros), cardWithMacros)
  assert.ok(!found.includes("user"))
  for (const key of ["town", "guide", "oath", "host", "item", "scribe"]) {
    assert.ok(found.includes(key), `expected ${key} in ${found.join(",")}`)
  }
})

const mood = { type: "object", properties: { mood: { type: "string" } }, required: ["mood"] }
const lines = { type: "array", items: { type: "string" }, maxItems: 3 }
const track = { type: "string", "x-catalog": "hymns" }
const staged: Card = {
  ...blank,
  catalogs: [{ id: "hymns", kind: "audio", items: [{ id: "dawn", variants: ["dawn.mp3"] }] }],
  state: gated.state!,
  theaters: [
    {
      id: ProductId.make("inner"),
      surface: "theater",
      label: "心声",
      on: true,
      schema: mood,
      text: "写出{{char}}的心绪。\n",
    },
    { id: ProductId.make("score"), label: "乐章", schema: track, inputPhase: "postState", text: "选一首。" },
    { id: ProductId.make("next"), surface: "composer", schema: lines, text: "至多三条。" },
    { id: ProductId.make("forum"), schema: mood, text: "论坛反应。", judge: " 有人围观？ " },
    {
      id: ProductId.make("rain"),
      text: "雨声。",
      inputPhase: "postState",
      when: { path: "/warmth", op: "gte", value: 5 },
    },
    { id: ProductId.make("aside"), label: "旁白", text: "一段旁白。", trigger: "demand" },
  ],
  media: { bgm: { theater: "score" } },
  views: [{ id: ProductId.make("hud"), html: "<p></p>", consumes: [ProductId.make("inner")] }],
}
/** What the outputs tab opens on a product. */
const draftOf = (p: Theater): ProductEditDraft => ({
  id: p.id,
  isNew: false,
  kind: productKind(p),
  label: p.label ?? p.id,
  text: p.text,
  mode: productMode(p),
  ...(p.judge && { judge: p.judge }),
  inputPhase: p.inputPhase ?? "scene",
  ...(p.agentRef && { agentRef: p.agentRef }),
  on: p.on !== false,
})

test("A card's outputs come back untouched, also when one is opened and saved as it was read", () => {
  assert.deepEqual(errors(staged), [])
  const m = manuscriptOf(staged)
  assert.ok(same(cardOf(staged, m), staged))
  const resaved = { ...m, theaters: m.theaters!.map((p) => editedProduct(p, draftOf(p))) }
  assert.ok(same(cardOf(staged, resaved), staged))
  assert.ok(!("theaters" in cardOf(blank, { ...manuscriptOf(blank), theaters: [] })))
  assert.ok(!("theaters" in cardOf(staged, { ...m, theaters: [] })))
})

test("Editing an output's words or trigger keeps its schema, surface and condition", () => {
  const m = manuscriptOf(staged)
  const triggers = {
    turn: { mode: "turn", trigger: "turn", judge: undefined },
    auto: { mode: "auto", trigger: "turn", judge: "她动摇了吗？" },
    manual: { mode: "manual", trigger: "demand", judge: undefined },
  } as const
  for (const { mode, trigger, judge } of Object.values(triggers)) {
    const theaters = m.theaters!.map((p) =>
      editedProduct(p, { ...draftOf(p), text: "改过的提示词。", mode, judge: "她动摇了吗？" }),
    )
    const next = cardOf(staged, { ...m, theaters })
    assert.deepEqual(errors(next), [])
    next.theaters!.forEach((p, i) => {
      const was = staged.theaters![i]
      assert.deepEqual(
        [p.id, p.schema, p.surface, p.when, p.inputPhase],
        [was.id, was.schema, was.surface, was.when, was.inputPhase],
      )
      assert.deepEqual([p.text, p.trigger ?? "turn", p.judge], ["改过的提示词。", trigger, judge])
    })
  }
  const rain = staged.theaters![4]
  const composer = editedProduct(rain, { ...draftOf(rain), kind: "composer" })
  assert.deepEqual([composer.surface, composer.when], ["composer", rain.when])
})

test("Only an output nothing relies on may change kind, and only a bound one must stay", () => {
  const ids = (keep: (p: Theater) => boolean) => staged.theaters!.filter(keep).map((p) => p.id)
  assert.deepEqual(
    ids((p) => isWiredProduct(p, staged)),
    ["inner", "score", "forum", "rain"],
  )
  assert.deepEqual(
    ids((p) => isBoundProduct(p.id, staged)),
    ["inner", "score"],
  )
})

test("An output says when it is written and by whom only where the author chose otherwise", () => {
  const aside: Theater = { id: ProductId.make("aside"), label: "旁白", text: "一段旁白。" }
  const later = editedProduct(aside, { ...draftOf(aside), inputPhase: "postState", agentRef: "builtin:sweep" })
  assert.deepEqual([later.inputPhase, later.agentRef], ["postState", "builtin:sweep"])
  assert.deepEqual(
    editedProduct(later, { ...draftOf(later), inputPhase: "scene", agentRef: undefined }),
    editedProduct(aside, draftOf(aside)),
  )
  assert.ok(!("inputPhase" in editedProduct(undefined, { ...draftOf(aside), isNew: true })))
  // one that says `scene` in so many words keeps them
  const said: Theater = { ...aside, inputPhase: "scene" }
  assert.deepEqual(editedProduct(said, draftOf(said)), said)
})

test("A draft opens on the tab that holds what it changed", () => {
  assert.equal(manuscriptTab(["/theaters/0/text"]), "products")
  assert.equal(manuscriptTab(["/theaters/0/text", "/media/bgm"]), "products")
  assert.equal(manuscriptTab(["/theaters/0/text", "/lore/0/text"]), "prompts")
  assert.equal(manuscriptTab(["/theaters/0/text", "/title"]), "card")
  assert.equal(manuscriptTab(["/state/initial"]), "products")
  assert.equal(manuscriptTab(["/state/schema/properties/tide/x-prompt", "/theaters/0/text"]), "products")
  assert.equal(manuscriptTab(["/state/schema", "/fiction/0/when"]), "prompts")
  assert.equal(manuscriptTab(["/logic"]), "card")
})

test("cardHoles follows the outputs being edited, not the ones on the shelf", () => {
  const m = manuscriptOf(staged)
  assert.deepEqual(cardHoles(m, staged), ["char"])
  const theaters = m.theaters!.map((p, i) =>
    i === 0 ? { ...p, text: "{{mentor}}的心绪。", judge: "{{rival}}在场？" } : p,
  )
  assert.deepEqual(cardHoles({ ...m, theaters }, staged), ["mentor", "rival"])
})

test("validNameKey and renameCardName handle create, rename-in-place, and removal", () => {
  assert.ok(validNameKey("char"))
  assert.ok(validNameKey("_city_2"))
  assert.ok(!validNameKey("user"))
  assert.ok(!validNameKey("1bad"))
  assert.ok(!validNameKey("bad key"))
  let m = manuscriptOf(blank)
  m = renameCardName(m, null, "char", "谢明昭")
  m = renameCardName(m, null, "city", "雾港")
  assert.deepEqual(Object.entries(m.names), [
    ["char", "谢明昭"],
    ["city", "雾港"],
  ])
  m = renameCardName(m, "char", "lead", "沈青")
  assert.deepEqual(Object.entries(m.names), [
    ["lead", "沈青"],
    ["city", "雾港"],
  ])
  m = renameCardName(m, "lead", "lead", "")
  assert.deepEqual(Object.entries(m.names), [["city", "雾港"]])
})
