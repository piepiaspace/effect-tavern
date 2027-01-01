// The test suite's own cards, built here: no test reads a card file. `full` is the smallest card on which every stage
// has something to do, `chat` is the plain shape most tests run on, `verbatim` is text a YAML printer must not change.
// The text in them is placeholder: a test that depends on what a field says sets it itself.
import type { Card } from "../../src/card.ts"
import { CardId, PackId, ProductId } from "../../src/ids.ts"
export * from "../../support/rows.ts"
import type { Rows } from "../../src/layer.ts"
import type { Theater } from "../../src/theater.ts"

const fixtureTheaters: readonly Theater[] = [
  {
    id: ProductId.make("options"),
    label: "行动选项",
    surface: "composer",
    schema: { type: "array", items: { type: "string" }, maxItems: 4 },
    on: true,
    text: "Four inputs that could come next.",
  },
  {
    id: ProductId.make("inner"),
    label: "人物心声",
    surface: "theater",
    trigger: "demand",
    text: "What the character thought this scene but did not say.",
  },
]

/** Explicit opt-ins for fixtures that exercise per-turn settlement and compressed history: `options` switched on,
 *  one standing language entry, and no switches or lexicon. */
export const recordingPlayer: Rows = {
  pack: {
    id: PackId.make("starter"),
    name: "基础写作包",
    entries: [{ id: "language", title: "语言", text: "使用自然、舒展的现代中文写作。", activation: "always" }],
    theaters: fixtureTheaters,
    snippets: [
      { id: "aside", name: "场外", text: "", note: true },
      { id: "again", name: "继续", text: "继续。", note: true },
    ],
    format: [{ id: "quotes", label: "「」", text: "「", after: "」" }],
  },
}

/** The standard theaters, every one manual (`trigger: "demand"`): `inner` to demand, nothing else asked automatically. */
export const theatersOff: Rows = {
  pack: {
    id: PackId.make("starter"),
    name: "基础写作包",
    theaters: fixtureTheaters.map((t) => ({ ...t, on: true, trigger: "demand" as const })),
  },
}

/** One state tree with each shape a field takes: numbers with and without bounds, an object holding a list, and a list
 *  that only grows. `bond` is what the variants of `fiction` and the layers of `full.lore` turn on. */
const state: NonNullable<Card["state"]> = {
  schema: {
    type: "object",
    properties: {
      hp: {
        type: "integer",
        minimum: 0,
        maximum: 100,
        "x-label": "体力",
        "x-group": "Body",
        "x-prompt": "玩家受伤时减 10，没有受伤时不变",
      },
      foe: {
        type: "integer",
        minimum: 0,
        "x-label": "对手体力",
        "x-group": "People",
        "x-prompt": "对手受伤时减 10 并记事件 strike:hit，没有受伤时不变",
      },
      bond: {
        type: "integer",
        minimum: -30,
        maximum: 100,
        "x-label": "信任",
        "x-group": "People",
        "x-start": true,
        "x-prompt": "对方更信任玩家时加 4，完全放下防备时加 8，并记事件 warmth:close",
      },
      scene: {
        type: "object",
        "x-label": "场景",
        "x-prompt": "当前地点与在场人物",
        properties: {
          place: { type: "string" },
          present: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string" }, mood: { enum: ["calm", "tense"] } },
              required: ["name", "mood"],
            },
          },
        },
        required: ["place", "present"],
      },
      people: {
        type: "array",
        "x-label": "新人物",
        "x-fold": "append",
        "x-prompt": "本轮新出场的人物，每人一行；没有则不写",
        items: {
          type: "object",
          properties: { name: { type: "string" }, note: { type: "string" } },
          required: ["name", "note"],
        },
      },
    },
    required: ["hp", "foe", "bond", "scene", "people"],
  },
  initial: { hp: 40, foe: 30, bond: 0, scene: { place: "", present: [] }, people: [] },
}

/** State, prose that varies with `bond`, and two openings, the second with a patch: no lore, guard or lexicon, so a
 *  turn is narrate and record only. */
export const chat: Card = {
  id: CardId.make("fixture"),
  title: "测试卡",
  summary: "覆盖通用契约的最小卡片。",
  version: "1.0",
  source: "hand",
  persona: { text: "玩家设定占位。" },
  fiction: [
    { id: "host", label: "角色", text: "角色设定占位。" },
    {
      id: "host-guarded",
      label: "角色（戒备）",
      group: "角色态度",
      condition: "信任不足时",
      when: { path: "bond", op: "lt", value: 8 },
      text: "信任不足时的态度占位。",
    },
    {
      id: "host-open",
      label: "角色（信任）",
      group: "角色态度",
      condition: "信任足够后",
      when: { path: "bond", op: "gte", value: 8 },
      text: "信任足够后的态度占位。",
    },
    { id: "style", label: "文风", text: "文风要求占位。" },
  ],
  greetings: [
    { text: "第一个开场占位。" },
    { patches: [{ op: "replace", path: "/bond", value: 4 }], text: "第二个开场占位。" },
  ],
  state,
  lore: [],
  guard: [],
}

/** Prose and one opening, and nothing else: no persona, name, state or lore. */
export const bare: Card = {
  id: CardId.make("bare"),
  title: "纯文本测试卡",
  fiction: [{ id: "host", text: "角色设定占位。" }],
  greetings: [{ text: "开场占位。" }],
  lore: [],
  guard: [],
}

/** `chat` with every structure a turn can settle: a heading, an ending, a guard, a lexicon rule, and lore in each
 *  standing. `setting` is always in play. `secret` has three layers: the first is open from the start, the second
 *  unlocks at `bond` 8 and stays unlocked when it falls back, the third comes only through the window an event opens.
 *  `sealed` is never in play. */
export const full: Card = {
  ...chat,
  heading: "scene.place",
  names: { char: "角色" },
  over: {
    any: [
      { path: "hp", is: 0 },
      { path: "foe", is: 0 },
    ],
  },
  lore: [
    { id: "setting", title: "地点", activation: "always", text: "常驻地点设定占位。" },
    {
      id: "secret",
      layers: ["第一层：公开的传闻。", "第二层：信任后得知的事实。", "第三层：事件揭示的真相。"],
      condition: "信任足够后见第二层，事件发生后见第三层",
      unlock: [{ all: [] }, { path: "bond", op: "gte", value: 8 }],
      offer: { any: [{ event: "strike:hit" }, { event: "warmth:close" }] },
    },
    { id: "sealed", layers: ["从不入场的设定。"], unlock: { any: [] }, offer: { all: [] } },
  ],
  guard: ["角色不会离场"],
  lexicon: [{ id: "fingers", pattern: "手指.{0,12}?松开", tag: "cliche" }],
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

/** A world whose rules are code: `normalize` moves the clock on every record, `derive` counts the days a midnight
 *  passage closes. Its greeting names the player, and `timeline` opens layer by layer as `doubt` grows. */
export const logical: Card = {
  id: CardId.make("logical"),
  title: "逻辑测试卡",
  summary: "覆盖 logic 与 passages 的最小卡片。",
  names: { char: "角色" },
  fiction: [
    { id: "host", label: "角色", text: "角色设定占位。" },
    {
      id: "again",
      label: "又一天",
      condition: "从第二天起",
      when: { path: "derived.day", op: "gte", value: 2 },
      text: "第二天起的态度占位。",
    },
  ],
  greetings: [{ text: "早安，{{user}}。开场占位。" }],
  state: {
    schema: {
      type: "object",
      properties: {
        hour: {
          type: "integer",
          minimum: 7,
          maximum: 24,
          "x-label": "时刻",
          "x-prompt": "每过一小时加 1，没有过去时不变",
        },
        doubt: {
          type: "integer",
          minimum: 0,
          maximum: 12,
          "x-label": "疑心",
          "x-prompt": "玩家追问时加 1，没有追问时不变",
        },
        past: { type: "array", "x-hidden": true, items: { enum: ["probed", "plain"] } },
      },
      required: ["hour", "doubt", "past"],
    },
    initial: { hour: 7, doubt: 0, past: [] },
  },
  logic: `export function normalize(next, prev) {
  if (next.hour <= prev.hour && prev.hour < 24) next.hour = prev.hour + 1
  next.past = prev.past
  return next
}
export function derive(state) {
  return { day: state.past.length + 1 }
}
`,
  passages: [
    {
      when: { path: "hour", op: "gte", value: 24 },
      boundary: "reset",
      patches: [
        { op: "replace", path: "/hour", value: 7 },
        { op: "add", path: "/past/-", value: "plain" },
      ],
      text: "早安，{{user}}。新的一天占位。",
    },
  ],
  lore: [
    {
      id: "timeline",
      layers: ["第一层：一开始就知道的来历。", "第二层：起疑后得知的事实。", "第三层：瞒不住时露出的真相。"],
      condition: "疑心到 3 见第二层，到 6 见第三层",
      unlock: [{ all: [] }, { path: "doubt", op: "gte", value: 3 }, { path: "doubt", op: "gte", value: 6 }],
    },
  ],
  guard: [],
}
