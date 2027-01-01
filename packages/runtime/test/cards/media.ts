// The cards the media and view suites run on, built like `index.ts`'s: `media` binds every kind of media a card can
// (portraits that follow the state, illustrations after a paragraph, a track, a gallery) and carries its files beside
// it, `dock` is a side view that consumes two theaters, `panels` a dock and a per-turn view with one each. The files are real and small: 320x180 WebP pictures and one
// second of MP3, each with bytes of its own, one sound bare frames and one under an ID3 tag.
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Card } from "../../src/card.ts"
import { CardId, ProductId } from "../../src/ids.ts"
import { printCard } from "../../support/yaml.ts"

/** Where the files `media.catalogs` names are: `figure/base.webp` is `mediaDir/figure/base.webp`. */
export const mediaDir = fileURLToPath(new URL("./media/", import.meta.url))

const high = { path: "水位", op: "gte", value: 2 } as const
const rain = { path: "天气", is: "雨" } as const
const clear = { path: "天气", is: "晴" } as const
const picture = (id: string, label: string, file: string, when?: typeof high | typeof rain) => ({
  id,
  label,
  ...(when && { when }),
  variants: [file],
  aspect: "16 / 9",
})
const placed = {
  type: "array",
  maxItems: 2,
  items: {
    type: "object",
    properties: {
      afterParagraph: { type: "integer", minimum: 1 },
      id: { type: "string", "x-catalog": "scenes" },
    },
    required: ["afterParagraph", "id"],
  },
}
/** An opening as long as a real one, so a page that shows it has something to scroll and words to select. */
const opening = (first: string) =>
  [first, ...Array.from({ length: 6 }, (_, i) => `第${i + 2}段占位。${"这一句只为凑足一段的长度。".repeat(7)}`)].join(
    "\n\n",
  )
const tracked = {
  type: "array",
  maxItems: 1,
  items: { type: "object", properties: { id: { type: "string", "x-catalog": "tracks" } }, required: ["id"] },
}

export const media: Card = {
  id: CardId.make("media"),
  title: "媒体测试卡",
  summary: "覆盖立绘、插图、配乐与图鉴的最小卡片。",
  version: "1.0",
  source: "hand",
  names: { char: "看守" },
  fiction: [
    { id: "keeper", label: "看守", text: "{{char}}的设定占位。" },
    { id: "low", label: "低水位", group: "水位", condition: "水位低时", when: { not: high }, text: "低水位占位。" },
    { id: "high", label: "高水位", group: "水位", condition: "水位高时", when: high, text: "高水位占位。" },
    {
      id: "inside",
      label: "门已开",
      condition: "水位高且门开着",
      when: { all: [high, { path: "gate.open", is: true }] },
      text: "门已开占位。",
    },
  ],
  greetings: [
    { title: "晴天开场", text: opening("晴天开场占位。{{char}}在门口。") },
    {
      title: "雨天开场",
      patches: [{ op: "replace", path: "/天气", value: "雨" }],
      text: opening("雨天开场占位。{{char}}在门内。"),
    },
  ],
  state: {
    schema: {
      type: "object",
      properties: {
        水位: { type: "integer", minimum: 0, maximum: 3, "x-group": "环境", "x-prompt": "水位上升加 1，下降减 1" },
        天气: { enum: ["晴", "雨"], "x-group": "环境", "x-start": true, "x-prompt": "这一幕结束时的天气" },
        gate: {
          type: "object",
          "x-label": "门",
          "x-prompt": "open 是门是否打开，side 是它所在的一侧。没有变化时不写。",
          properties: { open: { type: "boolean" }, side: { enum: ["近侧", "中间", "远侧"] } },
          required: ["open", "side"],
        },
      },
      required: ["水位", "天气", "gate"],
    },
    initial: { 水位: 1, 天气: "晴", gate: { open: false, side: "近侧" } },
  },
  lore: [
    { id: "setting", title: "地点", activation: "always", text: "常驻地点设定占位。" },
    {
      id: "place",
      layers: ["地点第一层。", "地点第二层。"],
      condition: "一开始就有，水位高时给出第二层",
      unlock: { all: [] },
      offer: high,
    },
    {
      id: "visitor",
      layers: ["访客第一层。", "访客第二层。"],
      condition: "水位高时可见，门开时给出第二层",
      unlock: high,
      offer: { all: [high, { path: "gate.open", is: true }] },
    },
  ],
  guard: ["{{char}}没有替{{user}}做决定"],
  catalogs: [
    {
      id: "figure",
      kind: "image",
      baseUrl: "figure",
      items: [
        picture("figure_high", "人像·高水位", "high.webp", high),
        picture("figure_rain", "人像·雨天", "rain.webp", rain),
        picture("figure_base", "人像·默认", "base.webp"),
      ],
    },
    {
      id: "scenes",
      kind: "image",
      baseUrl: "scene",
      items: [
        picture("scene_high", "场景·高水位", "high.webp", high),
        picture("scene_rain", "场景·雨天", "rain.webp", rain),
        picture("scene_base", "场景·默认", "base.webp"),
      ],
    },
    {
      id: "tracks",
      kind: "audio",
      baseUrl: "audio",
      items: [
        { id: "track_clear", label: "曲目·晴", when: clear, variants: ["clear.mp3"] },
        { id: "track_rain", label: "曲目·雨", when: rain, variants: ["rain.mp3"] },
      ],
    },
  ],
  theaters: [
    {
      id: ProductId.make("scene_cg"),
      label: "插图",
      inputPhase: "postState",
      schema: placed,
      text: "按自然段序号选配至多两张插图；不需要时返回空数组。",
    },
    {
      id: ProductId.make("score"),
      label: "曲目",
      inputPhase: "postState",
      schema: tracked,
      text: "需要换曲时选一首；延续上一幕时返回空数组。",
    },
    { id: ProductId.make("inner"), surface: "theater", label: "心声", on: false, text: "{{char}}没有说出口的念头。" },
  ],
  media: {
    illustrations: [{ theater: ProductId.make("scene_cg") }],
    portraits: [{ catalog: "figure", label: "人像" }],
    gallery: ["scenes", "figure"],
    bgm: { theater: ProductId.make("score") },
  },
  views: [
    {
      id: ProductId.make("status_hud"),
      label: "状态栏",
      residency: "latest",
      frame: { height: 124 },
      css: `:root { color: light-dark(#28313a, #dde3e4); }
.board { box-sizing: border-box; height: 100%; display: flex; align-items: center; gap: 12px; padding: 12px; }
.portrait { width: 88px; aspect-ratio: 16 / 9; padding: 0; border: 0; }
.portrait img { display: block; width: 100%; height: 100%; object-fit: cover; }
.portrait[hidden], .play[hidden] { display: none; }
`,
      html: `<section class="board">
  <button type="button" class="portrait" id="portrait" hidden><img id="portrait-img" alt="" /></button>
  <p>状态栏占位：<b id="facts"></b></p>
  <button type="button" class="play" id="play" aria-pressed="false" hidden>播放</button>
  <audio id="audio" loop preload="metadata"></audio>
</section>
`,
      script: `const portrait = document.getElementById("portrait") as HTMLButtonElement
const image = document.getElementById("portrait-img") as HTMLImageElement
const play = document.getElementById("play") as HTMLButtonElement
const audio = document.getElementById("audio") as HTMLAudioElement
let shown: NonNullable<typeof tavern.current.media.portraits.figure>["id"] | "" = ""

portrait.addEventListener("click", () => {
  if (shown) tavern.lightbox("figure", shown)
})
const pressed = () => play.setAttribute("aria-pressed", String(!audio.paused))
audio.addEventListener("play", pressed)
audio.addEventListener("pause", pressed)
play.addEventListener("click", () => {
  if (audio.paused) audio.play().catch(pressed)
  else audio.pause()
})

function render(snap: typeof tavern.current) {
  document.documentElement.style.colorScheme = snap.theme.scheme
  const s = snap.state
  document.getElementById("facts")!.textContent = [s.gate?.side, s.天气, s.水位].join(" · ")
  const figure = snap.media.portraits.figure
  portrait.hidden = !figure?.src
  if (figure?.src) {
    if (image.src !== figure.src) image.src = figure.src
    image.alt = figure.label
    shown = figure.id
  }
  const track = tavern.media("tracks", snap.media.bgm?.id === "track_rain" ? "track_rain" : "track_clear")
  play.hidden = !track?.src
  if (track?.src && audio.src !== track.src) audio.src = track.src
}

render(tavern.current)
tavern.subscribe(render)
`,
    },
  ],
}

/** `media` as an author keeps it, under `dir`: `card.yaml` with its files beside it. The card file's path. */
export const writeMedia = (dir: string): string => {
  mkdirSync(dir, { recursive: true })
  cpSync(mediaDir, dir, { recursive: true })
  const file = join(dir, "card.yaml")
  writeFileSync(file, printCard(media))
  return file
}

const attitude = (id: string, min: number, max?: number) => ({
  id,
  group: "态度",
  condition: "关系到了这一段时",
  when:
    max === undefined
      ? ({ path: "好感", op: "gte", value: min } as const)
      : ({
          all: [
            { path: "好感", op: "gte", value: min },
            { path: "好感", op: "lt", value: max },
          ],
        } as const),
  text: `态度占位（${id}）。`,
})

/** A banded number that picks the prose, a switch the player never sees, a confession that opens at 60, and a side
 *  dock that reads them all and takes `inner` and `options` off the host's hands. Its one track sits under a nested
 *  `baseUrl`. */
export const dock: Card = {
  id: CardId.make("dock"),
  title: "侧栏测试卡",
  names: { char: "来客" },
  persona: { text: "玩家设定占位。" },
  fiction: [
    { id: "guest", label: "来客", text: "{{char}}的设定占位。" },
    attitude("cold", -100, 0),
    attitude("known", 0, 60),
    attitude("close", 60),
  ],
  greetings: [
    { patches: [{ op: "replace", path: "/好感", value: 15 }], text: "第一个开场占位。" },
    { text: "第二个开场占位。" },
    { patches: [{ op: "replace", path: "/好感", value: 60 }], text: "第三个开场占位。" },
  ],
  state: {
    schema: {
      type: "object",
      properties: {
        好感: {
          type: "integer",
          minimum: -30,
          maximum: 100,
          "x-start": true,
          "x-bands": [
            { id: "cold", min: -30, label: "疏远" },
            { id: "known", min: 0, label: "相识" },
            { id: "close", min: 60, label: "亲近" },
          ],
          "x-prompt": "关系转好加 3，转坏减 3",
        },
        已告白: { type: "boolean", "x-hidden": true, "x-prompt": "来客说出心意后为 true" },
        room: {
          type: "object",
          "x-label": "房间",
          "x-prompt": "来客此刻所在的位置",
          properties: {
            place: { enum: ["门厅", "庭院"], "x-label": "地点" },
            note: { type: "string", "x-label": "备注" },
          },
          required: ["place", "note"],
        },
      },
      required: ["好感", "已告白", "room"],
    },
    initial: { 好感: 0, 已告白: false, room: { place: "门厅", note: "" } },
  },
  lore: [
    {
      id: "confession",
      layers: ["公开的传闻。", "没有说出口的心意。"],
      condition: "好感到 60 且尚未告白时给出第二层",
      unlock: { all: [] },
      offer: {
        all: [
          { path: "好感", op: "gte", value: 60 },
          { path: "已告白", is: false },
        ],
      },
    },
  ],
  guard: [],
  catalogs: [
    {
      id: "hymns",
      kind: "audio",
      baseUrl: "dock/audio",
      items: [{ id: "morning", label: "晨曲", variants: ["morning.mp3"] }],
    },
  ],
  theaters: [
    {
      id: ProductId.make("inner"),
      label: "心声",
      surface: "theater",
      on: true,
      schema: {
        type: "object",
        properties: { mood: { type: "string" }, whisper: { type: "string" } },
        required: ["mood", "whisper"],
      },
      text: "没有说出口的真实想法。",
    },
    {
      id: ProductId.make("options"),
      label: "行动选项",
      surface: "composer",
      on: true,
      schema: { type: "array", items: { type: "string" }, maxItems: 4 },
      text: "接下来可以做的几件事。",
    },
    {
      id: ProductId.make("score"),
      label: "曲目",
      inputPhase: "postState",
      schema: {
        ...tracked,
        items: { type: "object", properties: { id: { type: "string", "x-catalog": "hymns" } }, required: ["id"] },
      },
      text: "需要换曲时选一首。",
    },
  ],
  media: { bgm: { theater: ProductId.make("score") } },
  views: [
    {
      id: ProductId.make("notebook"),
      label: "手记",
      surface: "dock",
      dock: "side",
      frame: { width: 340 },
      consumes: [ProductId.make("inner"), ProductId.make("options")],
      html: `<section>
  <h2 id="band"></h2>
  <p id="place"></p>
  <p id="whisper"></p>
  <ul id="options"></ul>
</section>
`,
      script: `function render(snap: typeof tavern.current) {
  const meta = snap.meta["/好感"]
  document.getElementById("band")!.textContent = meta?.bandLabel ?? ""
  document.getElementById("place")!.textContent = snap.state.room?.place ?? ""
  document.getElementById("whisper")!.textContent = snap.turn?.theaters.inner?.whisper ?? ""
  const options = snap.turn?.theaters.options ?? []
  document.getElementById("options")!.replaceChildren(
    ...options.map((text) => {
      const item = document.createElement("li")
      const button = document.createElement("button")
      button.textContent = String(text)
      button.addEventListener("click", () => tavern.fill(String(text)))
      item.append(button)
      return item
    }),
  )
}
render(tavern.current)
tavern.subscribe(render)
`,
    },
  ],
}

/** A banded number, a list and the total code derives from it, under two views: a side dock that consumes one theater
 *  and falls back to a line of its own, and a per-turn view that waits for the other. */
export const panels: Card = {
  id: CardId.make("panels"),
  title: "双视图测试卡",
  fiction: [{ id: "host", text: "角色设定占位。" }],
  greetings: [{ text: "开场占位。" }],
  lore: [],
  guard: [],
  state: {
    schema: {
      type: "object",
      properties: {
        warmth: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          "x-label": "温度",
          "x-bands": [
            { id: "out", min: 0, label: "将熄" },
            { id: "low", min: 2, label: "微弱" },
            { id: "warm", min: 5, label: "稳定" },
            { id: "bright", min: 8, label: "旺盛" },
          ],
          "x-prompt": "升温加 2，降温减 2，没有变化时不写",
        },
        weather: { enum: ["晴", "雪"], "x-label": "天气", "x-prompt": "这一幕结束时的天气" },
        items: {
          type: "array",
          "x-label": "物件",
          "x-prompt": "有变化时写出完整清单，没有变化时不写",
          items: {
            type: "object",
            properties: { name: { type: "string" }, count: { type: "integer", minimum: 0 } },
            required: ["name", "count"],
          },
        },
      },
      required: ["warmth", "weather", "items"],
    },
    initial: { warmth: 6, weather: "雪", items: [{ name: "甲", count: 7 }] },
  },
  logic: `export function derive(state) {
  return { total: state.items.reduce((n, item) => n + item.count, 0) }
}
`,
  theaters: [
    {
      id: ProductId.make("voices"),
      label: "声音",
      inputPhase: "scene",
      schema: {
        type: "array",
        maxItems: 2,
        items: {
          type: "object",
          properties: { who: { type: "string" }, says: { type: "string" } },
          required: ["who", "says"],
        },
      },
      text: "这一幕里传来的声音，至多两段；没有时给空数组。",
    },
    {
      id: ProductId.make("options"),
      surface: "composer",
      label: "接下来",
      schema: { type: "array", items: { type: "string" }, maxItems: 3 },
      text: "接下来可以做的事。",
    },
  ],
  views: [
    {
      id: ProductId.make("hud"),
      label: "状态",
      surface: "dock",
      dock: "side",
      frame: { width: 300 },
      consumes: [ProductId.make("options")],
      html: `<h2 id="band"></h2>
<p id="total"></p>
<ul id="moves"></ul>
`,
      script: `function render(snap: typeof tavern.current) {
  const meta = snap.meta["/warmth"]
  document.getElementById("band")!.textContent = [meta?.label, meta?.bandLabel, snap.state.warmth].join(" · ")
  document.getElementById("total")!.textContent = String(snap.derived.total ?? 0)
  const options = snap.turn?.theaters.options ?? []
  const moves = options.length ? options : ["等一等"]
  document.getElementById("moves")!.replaceChildren(
    ...moves.map((text) => {
      const button = document.createElement("button")
      button.textContent = text
      button.addEventListener("click", () => tavern.fill(text))
      return button
    }),
  )
}
render(tavern.current)
tavern.subscribe(render)
`,
    },
    {
      id: ProductId.make("radio"),
      label: "声音",
      surface: "inline",
      frame: { height: 168 },
      consumes: [ProductId.make("voices")],
      html: `<ul id="voices"></ul>
`,
      script: `document.getElementById("voices")!.replaceChildren(
  ...(tavern.current.turn?.theaters.voices ?? []).map(({ who, says }) => {
    const item = document.createElement("li")
    item.textContent = who + "：" + says
    return item
  }),
)
`,
    },
  ],
}
