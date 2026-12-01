import { CardId, PackId, ProductId } from "../../src/ids.ts"
// The test suite's own cards: four YAML fixtures beside this file, and the two shapes most tests run on. The program
// ships no card; these are read by tests and by nothing else.
import type { Card } from "../../src/card.ts"
import { readCard } from "../../support/author.ts"
export * from "../../support/rows.ts"
import type { Rows } from "../../src/layer.ts"
import type { Product } from "../../src/product.ts"

const fixtureProducts: readonly Product[] = [
  {
    id: ProductId.make("options"),
    label: "行动选项",
    role: "theater",
    surface: "composer",
    shape: { kind: "list", max: 4 },
    on: true,
    text: "Four inputs that could come next.",
  },
  {
    id: ProductId.make("notes"),
    label: "事件摘要",
    role: "chronicle",
    shape: { kind: "text" },
    fold: "append",
    feed: true,
    on: false,
    text: "One or two plain sentences in the third person recording what <scene> settled on the page.",
  },
  {
    id: ProductId.make("inner"),
    label: "人物心声",
    role: "theater",
    surface: "theater",
    shape: { kind: "text" },
    on: false,
    text: "What the character thought this scene but did not say.",
  },
]

/** Explicit opt-ins for fixtures that exercise per-turn settlement and compressed history: `notes` and `options`
 *  switched on, one standing language entry, and no switches or lexicon. */
export const recordingPlayer: Rows = {
  pack: {
    id: PackId.make("starter"),
    name: "基础写作包",
    entries: [{ id: "language", title: "语言", text: "使用自然、舒展的现代中文写作。", activation: "always" }],
    products: fixtureProducts.map((p) => (p.id === "notes" ? { ...p, on: true } : p)),
    snippets: [
      { id: "aside", name: "场外", text: "", note: true },
      { id: "again", name: "继续", text: "继续。", note: true },
    ],
    format: [{ id: "quotes", label: "「」", text: "「", after: "」" }],
  },
}

/** Three standard product shapes, every one off: a theater product (`inner`) to demand, nothing else asked. */
export const productsOff: Rows = {
  pack: { id: PackId.make("starter"), name: "基础写作包", products: fixtureProducts.map((p) => ({ ...p, on: false })) },
}

export const cardNames = ["wuxia", "yandao", "banxing", "ri"]
export const cardFile = (name: string) => new URL(`${name}.yaml`, import.meta.url)
export const loadCard = async (name: string): Promise<Card> => readCard(cardFile(name))

/** 竹林, the self-check card; `chat` is the same card with everything structured switched off: no actions, lore or
 *  director, so a turn is narrate + record only (README §2). */
export const full = await loadCard("wuxia")
const { lexicon: _lexicon, names: _names, ...bare } = full
export const chat: Card = {
  ...bare,
  rules: { fields: full.rules.fields, actions: [] },
  lore: [],
  guard: [],
  director: false,
}

/** Text that a card file must carry as it is, not volume (#254): what stresses a YAML printer and parser (edge blanks,
 *  line ends, a line that reads as YAML, control characters, Unicode spaces, long lines), in every place an author
 *  writes. The shelf (Bun.YAML) and the app (the `yaml` package) export and re-install it as the same card. */
const awkward = [
  "  leading spaces\nand a second line",
  "trailing spaces   ",
  "trailing blank lines\n\n\n",
  "\n\nleading blank lines",
  "crlf\r\nline\r\n",
  "a\ttab\n\tindented by a tab",
  "{{user}} 对 {{char}} 说：「来。」",
  "key: v # x",
  "- x",
  "true",
  "0123",
  "nul\u0000bell\u0007esc\u001bdel\u007f",
  "﻿bom first",
  "nbsp ideographic　nel\u0085ls ps ",
  "zwj 👩‍👩‍👧 and 😀",
  "「引号」『书名』“双”‘单’ '\"",
  "|\n  >-",
]
export const verbatim: Card = {
  ...full,
  id: CardId.make("verbatim"),
  persona: { text: awkward[0] },
  fiction: [
    ...awkward.map((text, i) => ({ id: `awkward-${i}`, text })),
    { id: "long-cjk", text: "山川异域，风月同天。".repeat(20_000) }, // one line of 200 K characters
    { id: "long-spaced", text: "the wind rose. ".repeat(6_700).trimEnd() }, // one line of 100 K characters
  ],
  greetings: [...awkward.map((text) => ({ text })), { text: "开场", note: awkward.join("\n") }],
  lore: full.lore.map((entry) =>
    entry.layers
      ? { ...entry, layers: entry.layers.map((_, i) => awkward[i % awkward.length]) }
      : { ...entry, text: awkward[0] },
  ),
}
