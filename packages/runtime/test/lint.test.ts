import { test } from "vite-plus/test"
import { CardId, ProductId } from "../src/ids.ts"
// src/lint.ts: one bad card per rule, and the fixture cards with every diagnostic they carry listed.
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { runInNewContext } from "node:vm"
import { assembleFrontendDocument } from "../src/frontend/assemble.ts"
import { CLIENT_MEMBERS } from "../src/frontend/dts.ts"
import { lint } from "../src/lint.ts"
import { validateCard } from "../src/author.ts"
import { cardPaths } from "../src/paths.ts"
import { bare, chat, full } from "./cards/index.ts"
import { dock, media } from "./cards/media.ts"

const base: Card = {
  id: CardId.make("t"),
  fiction: [],
  greetings: [{ text: "开场。" }],
  lore: [],
  guard: [],
}

const bondState: Card["state"] = {
  schema: {
    type: "object",
    properties: { bond: { type: "integer", minimum: 0, maximum: 20 } },
    required: ["bond"],
  },
  initial: { bond: 0 },
}

const of = (card: Card) => lint(card).map((d) => `${d.level} ${d.rule} ${d.path}`)
const said = (card: Card, rule: string) =>
  lint(card)
    .filter((d) => d.rule === rule)
    .map((d) => `${d.level} ${d.path}: ${d.message}`)

test("The lore namespace is reserved for derived counters", () => {
  const ds = lint({
    ...base,
    state: {
      schema: { type: "object", properties: { lore: { type: "integer" } }, required: ["lore"] },
      initial: { lore: 0 },
    },
  })
  assert.ok(ds.some((d) => d.level === "error" && /reserved/i.test(d.message)))
  assert.ok(
    !lint({
      ...base,
      state: {
        schema: { type: "object", properties: { lorekeeper: { type: "integer" } }, required: ["lorekeeper"] },
        initial: { lorekeeper: 0 },
      },
    }).some((d) => d.rule === "reserved-path" || d.rule === "state-schema"),
  )
})

test("on-demand lore and short writable state prompts receive non-blocking semantic warnings", () => {
  const card: Card = {
    ...base,
    lore: [
      {
        id: "gate",
        title: "Gate",
        summary: "When the user mentions the gate, trigger this",
        judge: "Check relevance",
        text: "A stone gate.",
      },
    ],
    state: {
      schema: { type: "object", properties: { mood: { type: "string", "x-prompt": "Mood" } } },
      initial: { mood: "calm" },
    },
  }
  const diagnostics = lint(card)
  assert.ok(diagnostics.some((d) => d.rule === "lore-judge-not-question" && d.level === "warn"))
  assert.ok(diagnostics.some((d) => d.rule === "lore-summary-risk" && d.level === "warn"))
  assert.ok(diagnostics.some((d) => d.rule === "state-prompt-baseline" && d.level === "warn"))
  assert.ok(!diagnostics.some((d) => d.level === "error"))
  const conciseObservation: Card = {
    ...base,
    state: {
      schema: {
        type: "object",
        properties: { weather: { type: "string", "x-prompt": "这一幕结束时窗外的天气" } },
      },
      initial: { weather: "晴" },
    },
  }
  assert.ok(!lint(conciseObservation).some((d) => d.rule === "state-prompt-baseline"))
})

// A parked entry may contain output instructions. It round-trips through the shelf gate while disabled;
// reactivating it as prompt text runs the normal prose checks.
test("A parked entry may contain output instructions", () => {
  const text = "在每轮末尾列出四个选项。"
  const parked = { id: "backup", enabled: false, text }
  const restored = validateCard({ ...base, lore: [parked], fiction: [{ id: "backup", text: "另一项资产。" }] })
  assert.deepEqual(restored.diagnostics, [])
  assert.equal(restored.card!.lore[0].text, text)
  assert.ok(
    validateCard({ ...restored.card, lore: [{ ...parked, enabled: true }] }).diagnostics.some(
      (d) => d.rule === "inline-theater" && d.path === "lore.backup.text",
    ),
  )
})

test("broken-text: a lone surrogate anywhere in the card is an error at its place; a whole pair (an emoji) is text", () => {
  assert.deepEqual(of({ ...base, title: "a\udc00", greetings: [{ text: "开场\ud83d" }, { text: "😀" }] }), [
    "error broken-text greetings[0].text",
    "error broken-text title",
  ])
})

test("a key the author names is text too: a `names` key, a state initial key (#254)", () => {
  assert.deepEqual(
    lint({
      ...base,
      names: { "a\ud800": "Alice", b: "Bob" },
      state: {
        schema: {
          type: "object",
          properties: {
            people: {
              type: "object",
              additionalProperties: { type: "object", properties: { name: { type: "string" } } },
            },
          },
        },
        initial: { people: { "e\udc01": { name: "甲" }, "e😀": { name: "乙" } } },
      },
    })
      .filter((d) => d.rule === "broken-text")
      .map((d) => `${d.path}: ${d.message}`),
    ["names.a\ud800", "state.initial.people.e\udc01"].map(
      (p) => `${p}: the key holds half of a character (a lone UTF-16 surrogate), which no card file can carry`,
    ),
  )
})

test("orphan-event: an opening event nothing reads is a warn", () => {
  assert.deepEqual(
    of({
      ...base,
      greetings: [{ text: "开场。", events: ["talked", "gift"] }],
      lore: [
        {
          id: "x",
          layers: ["甲。", "乙。"],
          unlock: { all: [] },
          offer: { event: "gift" },
        },
      ],
    }).filter((d) => d.includes("orphan-event")),
    ["warn orphan-event greetings[0].events[0]"],
  )
})

// band-gap: variants on one field cover 0..20 edge to edge, or the lint names the hole / the overlap.
const banded = (...whens: Card["fiction"][number]["when"][]): Card => ({
  ...base,
  fiction: whens.map((when, i) => ({ id: `b${i}`, text: "带。", when })),
  state: bondState,
})

// unreachable-layer: an unlock outside the bounds; layers past every unlock behind an offer that never holds.
const lored = (lore: Card["lore"]): Card => ({
  ...base,
  state: bondState,
  lore,
})

test("dead-field, band-gap, and unreachable-layer", () => {
  assert.deepEqual(
    said(
      {
        ...base,
        state: {
          schema: {
            type: "object",
            properties: {
              bond: { type: "integer", minimum: 0, maximum: 20 },
              end: { type: "boolean", "x-hidden": true },
            },
            required: ["bond", "end"],
          },
          initial: { bond: 0, end: false },
        },
      },
      "dead-field",
    ),
    ["warn state.schema.properties.end: end is hidden and nothing reads it (no when, unlock, offer, heading or logic)"],
  )
  assert.deepEqual(
    said(banded({ path: "bond", op: "lt", value: 8 }, { path: "bond", op: "gte", value: 8 }), "band-gap"),
    [],
  )
  assert.deepEqual(
    said(banded({ path: "bond", op: "lt", value: 8 }, { path: "bond", op: "gt", value: 12 }), "band-gap"),
    ["warn state.schema.properties.bond: no fiction variant on bond holds at 8..12 (variants: b0, b1)"],
  )
  assert.deepEqual(
    said(
      banded({ path: "bond", op: "lte", value: 8 }, { path: "bond", op: "gte", value: 8 }, { path: "bond", is: 20 }),
      "band-gap",
    ),
    [
      "warn state.schema.properties.bond: fiction variants b0, b1 all hold at 8",
      "warn state.schema.properties.bond: fiction variants b1, b2 all hold at 20",
    ],
  )
  assert.deepEqual(said(banded({ path: "bond", op: "lt", value: 8 }), "band-gap"), []) // one variant is an addition, not bands
  assert.deepEqual(
    said(
      lored([
        {
          id: "a",
          layers: ["一。", "二。"],
          unlock: [{ all: [] }, { path: "bond", op: "gt", value: 20 }],
          offer: { not: { all: [] } },
        },
        {
          id: "b",
          layers: ["一。", "二。"],
          unlock: { all: [] },
          offer: {
            all: [
              { path: "bond", op: "lt", value: 3 },
              { path: "bond", op: "gt", value: 5 },
            ],
          },
        },
        {
          id: "c",
          layers: ["一。", "二。"],
          unlock: { all: [] },
          offer: { path: "lore.c.since", op: "gte", value: 3 },
        },
        { id: "d", layers: ["一。"], unlock: { any: [] }, offer: { all: [] } },
      ]),
      "unreachable-layer",
    ),
    [
      "warn lore.a.unlock[1]: no state within the fields' bounds satisfies layer 2's unlock together with the layers before it",
      "warn lore.a.layers[1]: layers 2..2 lie past every reachable unlock and the offer never holds",
      "warn lore.b.layers[1]: layers 2..2 lie past every reachable unlock and the offer never holds",
    ],
  )
})

// bad-section: `#` is the joint of `card:<entry>#<section>`; ids unique per entry; at most 8. An empty one is empty-text.
test("bad-section: `#` is the joint of `card:<entry>#<section>`; ids unique per entry; at most 8", () => {
  const sections = (ids: string[]) => ids.map((id) => ({ id, text: "节。" }))
  const card = lored([
    { id: "index", title: "", summary: "", text: " ", sections: [{ id: "map", title: "", text: "Dock." }] },
    { id: "x#y", layers: ["一。"], unlock: { all: [] }, offer: { all: [] } },
    { id: "s", layers: ["一。"], sections: sections(["a", "a", "b#c"]), unlock: { all: [] }, offer: { all: [] } },
    { id: "n", layers: ["一。"], sections: sections("abcdefghi".split("")), unlock: { all: [] }, offer: { all: [] } },
    { id: "e", layers: ["一。"], sections: [{ id: "a", text: " " }], unlock: { all: [] }, offer: { all: [] } },
  ])
  assert.deepEqual(said(card, "bad-section"), [
    "error lore.x#y: an entry id holds no #",
    "error lore.s.sections.a: a is declared twice",
    "error lore.s.sections.b#c: a section id holds no #",
    "error lore.n.sections: 9 sections (ceiling 8)",
  ])
  assert.deepEqual(said(card, "empty-text"), [
    "error lore.index.title: author text is empty",
    "error lore.index.summary: author text is empty",
    "error lore.index.sections.map.title: author text is empty",
    "error lore.e.sections.a: author text is empty",
  ])
})

test("field-in-prose: a field next to a number or a comparison, in any text the narrator reads", () => {
  assert.deepEqual(
    of({
      ...lored([{ id: "l", layers: ["当bond大于8时，他会说实话。"], unlock: { all: [] }, offer: { all: [] } }]),
      fiction: [{ id: "f", text: "bond达到12以后她不再试探。" }],
      greetings: [{ text: "她说：「bond 3 了。」" }],
    }),
    ["error field-in-prose fiction.f.text", "error field-in-prose lore.l.layers[0]"],
  )
})

test("state-path: a Cond, greeting patch, or heading naming a path no field declares", () => {
  assert.deepEqual(
    of({
      ...lored([
        {
          id: "l",
          layers: ["一。"],
          unlock: { path: "bnod", op: "gte", value: 1 },
          offer: { path: "lore.l.since", op: "gt", value: 2 },
        },
      ]),
      heading: "place",
      fiction: [{ id: "f", text: "带。", when: { path: "lore.x.shown", is: 0 } }],
      greetings: [{ text: "开场。", patches: [{ op: "replace", path: "/gold", value: 1 }] }],
    }).filter((d) => d.includes("state-path")),
    [
      "error state-path greetings[0].patches[0]",
      "error state-path fiction.f.when",
      "error state-path lore.l.unlock",
      "error state-path heading",
    ],
  )
})

test("catalogs: an item's `when` is checked; a theater naming no catalog and duplicate ids are errors", () => {
  assert.deepEqual(
    of({
      ...base,
      state: bondState,
      catalogs: [
        {
          id: "cg",
          items: [
            { id: "a", when: { path: "bnod", is: 1 } },
            { id: "b", when: { path: "bond", op: "gt", value: 3 } },
            { id: "a" },
          ],
        },
        { id: "cg", items: [] },
      ],
      theaters: [
        {
          id: ProductId.make("pics"),
          text: "插图",
          inputPhase: "postState",
          schema: {
            type: "object",
            properties: {
              here: { type: "string", "x-catalog": "cg" },
              there: {
                type: "array",
                items: { type: "object", properties: { id: { type: "string", "x-catalog": "gc" } } },
              },
            },
          },
        },
      ],
    }).filter((d) => /catalog|state-path/.test(d)),
    [
      "error state-path catalogs.cg.items.a.when",
      "error unknown-catalog theaters.pics.schema.properties.there.items.properties.id.x-catalog",
      "error duplicate-catalog-item catalogs.cg",
      "error duplicate-catalog-item catalogs.cg.items.a",
    ],
  )
  assert.deepEqual(
    lint({
      ...base,
      catalogs: [{ id: "cg", items: [{ id: "a" }] }],
      theaters: [
        {
          id: ProductId.make("bad_options"),
          text: "选项",
          inputPhase: "postState",
          surface: "composer",
          trigger: "demand",
          judge: "本轮是否需要选项？",
          schema: { type: "string", "x-catalog": "gc" },
        },
      ],
    })
      .filter((d) => d.path.startsWith("theaters.bad_options"))
      .map((d) => `${d.rule} ${d.path}: ${d.message}`),
    [
      "bad-theater theaters.bad_options: judge applies only to automatic theaters",
      "bad-theater theaters.bad_options: schema: composer schema must be an array of strings",
      "unknown-catalog theaters.bad_options.schema.x-catalog: gc is not a catalog of this card",
    ],
  )
  assert.ok(lint({ ...base, persona: {} }).some((d) => d.rule === "empty-persona"))
  assert.deepEqual(
    lint({ ...base, persona: { name: "张三", text: "" } }).filter((d) => d.path.startsWith("persona")),
    [],
  )
  assert.ok(lint({ ...base, names: { user: "张三" } }).some((d) => d.path === "names.user" && d.level === "error"))
})

test("user binding depends on the active persona, with one warning per unnamed default", () => {
  const addressed = { ...base, greetings: [{ text: "你好，{{user}}" }], guard: ["{{ user }}"] }
  const persona = { text: "无名剑客" }
  assert.deepEqual(of(addressed), [])
  assert.deepEqual(of({ ...addressed, persona: { name: "阿青" } }), [])
  assert.deepEqual(of({ ...base, persona }), [])
  for (const name of ["", "  ", "bad\nname"]) {
    assert.deepEqual(of({ ...addressed, persona: { ...persona, name } }), ["warn unnamed-persona persona"])
  }
  assert.deepEqual(of({ ...addressed, persona }), ["warn unnamed-persona persona"])
  assert.deepEqual(of({ ...base, persona: {} }), ["error empty-persona persona"])
})

test("unfilled-name: a non-managed hole the card gives no default, wherever its text is", () => {
  const holed: Card = {
    ...base,
    names: { char: "依瑞丝" },
    persona: { text: "{{char}} 与 {{user}}，{{a}}" },
    fiction: [{ id: "f", text: "{{b}}" }],
    greetings: [{ text: "{{c}}" }],
    lore: [
      {
        id: "l",
        layers: ["{{d}}。"],
        sections: [{ id: "map", title: "{{dock}}", text: "The map." }],
        unlock: { all: [] },
        offer: { any: [] },
      },
    ],
    theaters: [{ id: ProductId.make("town"), text: "{{f}}" }],
    guard: ["{{g}}"],
  }
  assert.deepEqual(said(holed, "unfilled-name"), [
    "warn persona.text: {{a}} has no default in the card's names",
    "warn fiction.f.text: {{b}} has no default in the card's names",
    "warn greetings[0].text: {{c}} has no default in the card's names",
    "warn lore.l.layers[0]: {{d}} has no default in the card's names",
    "warn lore.l.sections.map.title: {{dock}} has no default in the card's names",
    "warn theaters.town.text: {{f}} has no default in the card's names",
    "warn guard[0]: {{g}} has no default in the card's names",
  ])
})

test("unsupported-macro: a scripted macro or anything else in braces that is not a plain key", () => {
  assert.deepEqual(
    said(
      {
        ...base,
        names: { x: "X" },
        persona: { text: "{{x}} {{setvar::hp::1}} {{random::a,b}}" },
        theaters: [{ id: ProductId.make("town"), text: "{{ 1x }}" }],
      },
      "unsupported-macro",
    ),
    [
      "error persona.text: {{setvar::hp::1}} is not a name: only a plain {{key}} is filled",
      "error persona.text: {{random::a,b}} is not a name: only a plain {{key}} is filled",
      "error theaters.town.text: {{ 1x }} is not a name: only a plain {{key}} is filled",
    ],
  )
})

test("inline-theater: an output format asked in the text", () => {
  assert.deepEqual(of({ ...base, persona: { text: "每次回复末尾附上状态栏，并给出三个选项。" } }), [
    "error inline-theater persona.text",
  ])
  assert.match(lint({ ...base, persona: { text: "在回复的末尾列出选项。" } })[0].hint!, /theater/)
})

test("empty-greeting: a greeting is text, a note, or both; with neither there is no node 0", () => {
  assert.deepEqual(of({ ...base, greetings: [{ text: "开场。" }, { note: "由叙事者开场。" }, { patches: [] }] }), [
    "error empty-greeting greetings[2]",
  ])
  assert.ok(of({ ...base, greetings: [{ text: "  " }] }).includes("error empty-greeting greetings[0]"))
})

// Card.media, Catalog.kind, media-bound HTTPS baseUrl/variants, and blank labels:
test("Card.media, Catalog.kind, media-bound HTTPS baseUrl/variants, and blank labels", () => {
  const validMedia: Card = {
    ...base,
    state: bondState,
    catalogs: [
      {
        id: "crossings",
        kind: "image",
        baseUrl: "https://media.tavern.example/ferry/crossings",
        items: [
          { id: "dawn", label: "渡口晨雾", when: { path: "bond", op: "gte", value: 0 }, variants: ["dawn.webp"] },
        ],
      },
      {
        id: "ferryman",
        kind: "image",
        baseUrl: "https://media.tavern.example/ferry/ferryman/",
        items: [{ id: "calm", label: "船夫静候", variants: ["sub/calm-1.webp", "sub/calm-2.webp"] }],
      },
      {
        id: "ferry_bgm",
        kind: "audio",
        baseUrl: "https://media.tavern.example/ferry/audio",
        items: [{ id: "clear", label: "晴江远棹", variants: ["clear.mp3"] }],
      },
      {
        id: "pure_enum",
        items: [{ id: "tag_a" }, { id: "tag_b" }],
      },
    ],
    theaters: [
      {
        id: ProductId.make("ferry_cg"),
        text: "插图",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            properties: {
              afterParagraph: { type: "integer" },
              id: { type: "string", "x-catalog": "crossings" },
            },
            required: ["afterParagraph", "id"],
          },
        },
      },
      {
        id: ProductId.make("sketch"),
        trigger: "demand",
        text: "速写",
        inputPhase: "postState",
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: {
              afterParagraph: { type: "integer" },
              id: { type: "string", "x-catalog": "crossings" },
            },
            required: ["afterParagraph", "id"],
          },
        },
      },
      {
        id: ProductId.make("score"),
        text: "配乐",
        inputPhase: "postState",
        schema: {
          type: "array",
          maxItems: 1,
          items: {
            type: "object",
            properties: { id: { type: "string", "x-catalog": "ferry_bgm" } },
            required: ["id"],
          },
        },
      },
      {
        id: ProductId.make("tags"),
        text: "标签",
        inputPhase: "postState",
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string", "x-catalog": "pure_enum" } },
            required: ["id"],
          },
        },
      },
    ],
    media: {
      illustrations: [{ theater: "ferry_cg" }, { theater: "sketch" }],
      portraits: [
        { catalog: "ferryman", label: "船夫" },
        { id: "ferryman_alt", catalog: "ferryman", label: "船夫远景" },
      ],
      gallery: ["crossings", "ferryman"],
      bgm: { theater: "score" },
    },
  }
  assert.deepEqual(lint(validMedia), [])

  // Theater binding, shape, slot ID, gallery, kind mismatch, URL/variant, and blank label errors
  const brokenMedia: Card = {
    ...validMedia,
    catalogs: [
      {
        id: "bad_url",
        kind: "audio", // contradicts illustrations (image)
        baseUrl: "http://insecure.example/cg",
        items: [{ id: "x", label: "  ", variants: ["/abs.webp", "../escape.webp"] }],
      },
      {
        id: "no_url",
        // kind omitted, bound to BOTH gallery (image) and bgm (audio) -> conflict!
        items: [{ id: "y", variants: [] }, { id: "z" }],
      },
    ],
    theaters: [
      {
        id: ProductId.make("wrong_illust"),
        text: "错插图",
        inputPhase: "postState",
        schema: {
          type: "array",
          items: { type: "object", properties: { id: { type: "string", "x-catalog": "bad_url" } }, required: ["id"] },
        },
      },
      {
        id: ProductId.make("wrong_bgm"),
        text: "错曲目",
        inputPhase: "postState",
        // maxItems: 2 instead of 1
        schema: {
          type: "array",
          maxItems: 2,
          items: { type: "object", properties: { id: { type: "string", "x-catalog": "no_url" } }, required: ["id"] },
        },
      },
    ],
    media: {
      illustrations: [{ theater: "wrong_illust" }, { theater: "wrong_illust" }, { theater: "missing_illust" }],
      portraits: [
        { catalog: "bad_url", label: " " },
        { id: "bad_url", catalog: "missing_cat" }, // collides with previous effective slot id `bad_url`
      ],
      gallery: ["no_url", "no_url", "missing_gallery"],
      bgm: { theater: "wrong_bgm" },
    },
  }
  const ds = lint(brokenMedia)
  const paths = cardPaths(brokenMedia)
  for (const d of ds) assert.ok(paths.has(d.path), `diagnostic path not in cardPaths: ${d.path}`)
  assert.deepEqual(
    ds.map((d) => `${d.level} ${d.rule} ${d.path}`),
    [
      "error empty-text catalogs.bad_url.items.x.label",
      "error empty-text media.portraits[0].label",
      "error bad-media-theater media.illustrations[0].theater",
      "error duplicate-media-binding media.illustrations[1].theater",
      "error unknown-theater media.illustrations[2].theater",
      "error bad-media-theater media.bgm.theater",
      "error duplicate-media-slot media.portraits[1].id",
      "error unknown-catalog media.portraits[1].catalog",
      "error duplicate-media-binding media.gallery[1]",
      "error unknown-catalog media.gallery[2]",
      "error media-kind-mismatch media.illustrations[0].theater",
      "error media-kind-mismatch media.portraits[0].catalog",
      "error bad-media-url catalogs.bad_url.baseUrl",
      "error bad-media-variant catalogs.bad_url.items.x.variants[0]",
      "error bad-media-variant catalogs.bad_url.items.x.variants[1]",
      "error media-kind-mismatch catalogs.no_url",
      "error bad-media-variant catalogs.no_url.items.y.variants",
      "error bad-media-variant catalogs.no_url.items.z",
    ],
  )

  // Bundle catalogs: a relative or absent base is the card's own folder; every media catalog is gated, bound or not.
  const { media: _media, theaters: _theaters, ...plain } = validMedia
  const bundled: Card = {
    ...plain,
    catalogs: [
      { id: "root", items: [{ id: "bg", variants: ["bg.png"] }] },
      {
        id: "faces",
        kind: "image",
        baseUrl: "portraits/ferryman/",
        items: [{ id: "calm", variants: ["calm.webp", "song.mp3", "draft.psd", "Calm.JPEG"] }],
      },
      { id: "sfx", kind: "audio", items: [{ id: "click" }] },
      { id: "fonts", kind: "font", baseUrl: "fonts", items: [{ id: "serif", variants: ["serif.woff2"] }] },
      { id: "abs", baseUrl: "/srv/media", items: [{ id: "a", variants: ["a.png"] }] },
      { id: "file", baseUrl: "file:///tmp", items: [{ id: "a", variants: ["a.png"] }] },
      { id: "up", baseUrl: "../shared", items: [{ id: "a", variants: ["a.png"] }] },
      { id: "plain", items: [{ id: "x", label: "选项" }] },
    ],
  }
  assert.deepEqual(
    lint(bundled).map((d) => `${d.level} ${d.rule} ${d.path}`),
    [
      "error media-kind-mismatch catalogs.faces.items.calm.variants[1]",
      "error bad-media-variant catalogs.faces.items.calm.variants[2]",
      "error bad-media-variant catalogs.sfx.items.click",
      "error bad-media-url catalogs.abs.baseUrl",
      "error bad-media-url catalogs.file.baseUrl",
      "error bad-media-url catalogs.up.baseUrl",
    ],
  )
})

// World-contract view linting: duplicate ids, overlapping consumes (allowing latest + past),
// illustrations conflict, stage uniqueness, and script syntax via sucrase.
test("bad-view (#342): view lint checks world contracts without policing HTML/CSS", () => {
  const viewed: Card = {
    ...base,
    theaters: [
      { id: ProductId.make("inner"), text: "心声" },
      {
        id: ProductId.make("cg"),
        text: "插画",
        inputPhase: "postState",
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: {
              afterParagraph: { type: "integer" },
              id: { type: "string", "x-catalog": "faces" },
            },
            required: ["afterParagraph", "id"],
          },
        },
      },
    ],
    catalogs: [
      { id: "faces", kind: "image", baseUrl: "https://x.example/", items: [{ id: "a", variants: ["a.png"] }] },
    ],
    media: { illustrations: [{ theater: "cg" }] },
    views: [
      {
        id: ProductId.make("hud"),
        residency: "latest",
        consumes: [ProductId.make("inner")],
        html: "<div>latest</div>",
      },
      { id: ProductId.make("past"), residency: "past", consumes: [ProductId.make("inner")], html: "<div>past</div>" },
    ],
  }
  assert.deepEqual(
    lint(viewed).filter((d) => d.rule === "bad-view" || d.rule === "duplicate-consumed-theater"),
    [],
  )

  const broken: Card = {
    ...viewed,
    views: [
      { id: ProductId.make("dup"), consumes: [ProductId.make("inner")], html: "<div>1</div>" },
      { id: ProductId.make("dup"), consumes: [ProductId.make("inner")], html: "<div>2</div>" },
      { id: ProductId.make("ill"), consumes: [ProductId.make("cg")], html: "<div>3</div>" },
      { id: ProductId.make("s1"), surface: "stage", html: "<div>s1</div>" },
      { id: ProductId.make("s2"), surface: "stage", html: "<div>s2</div>" },
      { id: ProductId.make("bad_js"), html: "<div></div>", script: "const x: = ;" },
    ],
  }
  const diags = lint(broken)
  assert.ok(diags.some((d) => d.rule === "bad-view" && d.message.includes("declared twice")))
  assert.ok(diags.some((d) => d.rule === "duplicate-consumed-theater" && d.message.includes("inner")))
  assert.ok(diags.some((d) => d.rule === "bad-view" && d.message.includes("media.illustrations")))
  assert.ok(diags.some((d) => d.rule === "bad-view" && d.message.includes("at most one stage")))
  assert.ok(diags.some((d) => d.rule === "bad-view" && d.path === "views.bad_js.script"))

  // each field of a view belongs to some surfaces: declared elsewhere, it is named at its own path
  const misplaced: Card = {
    ...viewed,
    views: [
      { id: ProductId.make("book"), surface: "stream", frame: { height: 300 }, html: "" },
      { id: ProductId.make("book2"), surface: "stream", chrome: "minimal", html: "" },
      { id: ProductId.make("strip"), dock: "top", mountOnEmpty: true, html: "" },
      { id: ProductId.make("game"), surface: "stage", chrome: "minimal", mountOnEmpty: false, html: "" },
      { id: ProductId.make("panel"), surface: "dock", mountOnEmpty: true, html: "" },
    ],
  }
  const paths = lint(misplaced)
    .filter((d) => d.rule === "bad-view")
    .map((d) => d.path)
    .sort()
  assert.deepEqual(paths, [
    "views.book.frame",
    "views.book2",
    "views.book2.chrome",
    "views.strip.dock",
    "views.strip.mountOnEmpty",
  ])
})

// The fixture cards (test/cards): clean but for the one entry `full` keeps out of play on purpose.
test("the fixture cards lint as expected", () => {
  for (const card of [bare, chat, media, dock]) assert.deepEqual(of(card), [], card.title)
  assert.deepEqual(of(full), ["warn unwired-condition lore.sealed.unlock"])
})

test("A band union covers adjacent intervals; invalid names and non-uniform constant tables are author errors", () => {
  const bands = [
    { id: "low", min: 0, label: "Low" },
    { id: "mid", min: 2, label: "Middle" },
    { id: "high", min: 5, label: "High" },
  ]
  const card: Card = {
    ...base,
    state: {
      schema: {
        type: "object",
        properties: { heat: { type: "integer", minimum: 0, maximum: 9, "x-bands": bands } },
        required: ["heat"],
      },
      initial: { heat: 0 },
    },
    fiction: [
      { id: "a", text: "A", when: { path: "heat", band: ["low", "mid"] } },
      { id: "b", text: "B", when: { path: "heat", band: "high" } },
    ],
  }
  assert.ok(!lint(card).some((d) => d.rule === "band-gap" || d.rule === "bad-band"))
  const invalid = lint({
    ...card,
    fiction: [card.fiction[0], { id: "typo", text: "B", when: { path: "heat", band: "hihg" } }],
  })
  assert.ok(invalid.some((d) => d.rule === "state-band" && d.message.includes("high")))
  assert.ok(invalid.some((d) => d.rule === "band-gap"))
})

test("These strings are data, including keys whose names are also schema keywords", () => {
  const row = { id: "A name", event: "An event", options: "Two words", path: "A path", key: "A key" }
  const card: Card = {
    ...base,
    state: {
      schema: {
        type: "object",
        properties: {
          guest: {
            type: "object",
            properties: Object.fromEntries(Object.keys(row).map((k) => [k, { type: "string" }])),
          },
        },
        required: ["guest"],
      },
      initial: { guest: row },
    },
    greetings: [{ text: "Start", patches: [{ op: "replace", path: "/guest", value: row }] }],
    fiction: [{ id: "bad id", text: "Text" }],
  }
  assert.deepEqual(
    lint(card)
      .filter((d) => d.rule === "bad-identifier")
      .map((d) => d.path),
    ["fiction[0].id"],
  )
})

test("dead fields and band gaps are reported", () => {
  const card: Card = {
    ...base,
    state: {
      schema: {
        type: "object",
        properties: {
          mode: { type: "boolean", "x-start": true, "x-hidden": true },
          heat: {
            type: "integer",
            minimum: 0,
            maximum: 10,
            "x-start": true,
            "x-bands": [
              { id: "low", min: 0, label: "Low" },
              { id: "mid", min: 3, label: "Mid" },
              { id: "high", min: 6, label: "High" },
            ],
          },
        },
        required: ["mode", "heat"],
      },
      initial: { mode: true, heat: 0 },
    },
    fiction: [
      { id: "mode", text: "Yes", when: { path: "/mode", is: true } },
      { id: "low", text: "Low", when: { path: "/heat", band: "low" } },
      { id: "high", text: "High", when: { path: "/heat", band: "high" } },
    ],
  }
  const diagnostics = lint(card)
  assert.deepEqual(
    diagnostics.filter((d) => d.rule === "dead-field"),
    [],
  )
  assert.ok(diagnostics.some((d) => d.rule === "band-gap" && d.message.includes("3..5")))
})

test("unwired-condition: a condition in words is said until a gate carries it out", () => {
  const never = { any: [] }
  const card: Card = {
    ...base,
    state: bondState,
    fiction: [
      { id: "wish", text: "a", condition: "熟络以后", when: never },
      { id: "bare", text: "b", condition: "熟络以后" },
      { id: "done", text: "c", condition: "熟络以后", when: { path: "bond", op: "gte", value: 8 } },
      { id: "off", text: "d", condition: "熟络以后", when: never, enabled: false },
      { id: "parked", text: "e", when: never },
    ],
    lore: [
      { id: "wish", title: "一", text: "a", condition: "告白以后", unlock: never },
      { id: "bare", title: "二", text: "b", condition: "告白以后" },
      { id: "done", title: "三", text: "c", condition: "告白以后", unlock: { path: "bond", op: "gte", value: 8 } },
    ],
  }
  assert.deepEqual(said(card, "unwired-condition"), [
    'warn fiction.wish.when: "熟络以后" is not wired yet: the entry stays out of play',
    'warn fiction.bare.when: "熟络以后" has no gate: the entry is in play whatever the state',
    "warn fiction.parked.when: the entry stays out of play until its gate is wired",
    'warn lore.wish.unlock: "告白以后" is not wired yet: the entry stays out of play',
    'warn lore.bare.unlock: "告白以后" has no gate: the entry is in play whatever the state',
  ])
  assert.ok(!lint(card).some((d) => d.rule === "band-gap" || d.level === "error"))
})

test("missing-condition: a wired gate is said until plain words tell of it", () => {
  const met = { path: "bond", op: "gte", value: 8 } as const
  const card = (condition?: string): Card => {
    const words = condition !== undefined && { condition }
    return {
      ...base,
      state: bondState,
      fiction: [
        { id: "warm", text: "a", when: met, ...words },
        { id: "off", text: "b", when: met, enabled: false },
        { id: "plain", text: "c" },
      ],
      lore: [
        { id: "locked", title: "一", text: "a", unlock: met, ...words },
        { id: "offered", title: "二", layers: ["b", "c"], unlock: { all: [] }, offer: met, ...words },
        { id: "open", title: "三", text: "d", unlock: { all: [] } },
        { id: "never", title: "四", text: "e", condition: "以后再说", unlock: { any: [] } },
      ],
    }
  }
  const wired = "the gate is wired, but no plain words say when the entry is in play"
  for (const blank of [undefined, "", "  "])
    assert.deepEqual(said(card(blank), "missing-condition"), [
      `warn fiction.warm.condition: ${wired}`,
      `warn lore.locked.condition: ${wired}`,
      `warn lore.offered.condition: ${wired}`,
    ])
  assert.deepEqual(said(card("信得过你以后"), "missing-condition"), [])
  assert.ok(!lint(card()).some((d) => d.level === "error"))
})

test("unknown-view-api: a view's script asks the client only for what the host has", () => {
  const view = (script: string, html = "<p></p>"): Card => ({
    ...base,
    views: [{ id: ProductId.make("hud"), html, script }],
  })
  const names = (card: Card) => said(card, "unknown-view-api")
  assert.equal(names(view("render(tavern.current)\ntavern.onChange(render)")).length, 1)
  assert.equal(names(view('window.tavern.on("changed", render)')).length, 1)
  assert.equal(names(view("", "<script>tavern.onChange(render)</script>")).length, 1)
  assert.deepEqual(
    names(
      view(
        'log("tavern.bad"); // tavern.bad\nfn();// tavern.bad',
        '<script type="application/json">{"example":"tavern.bad"}</script>',
      ),
    ),
    [],
  )
  assert.deepEqual(names(view("", '<script type="application/json">tavern.bad</script>')), [])
  assert.deepEqual(
    names(
      view(`type Snap = typeof tavern.current
// tavern.onChange is not one
const off = tavern.subscribe((s: Snap) => {})
tavern.on("history:delta", () => tavern?.fill("x"))
mytavern.other(); app.tavern.other()`),
    ),
    [],
  )

  // the names come from the declarations an author reads: they are the ones the host's own client answers to
  const doc = assembleFrontendDocument({
    view: { id: ProductId.make("hud"), html: "" },
    snapshot: { view: { id: "hud" }, media: { portraits: {}, catalogs: {} } } as never,
  })
  const prelude = /<script id="__tavern_prelude__">([\s\S]*?)<\/script>/.exec(doc)![1]
  const events = { addEventListener: () => {} }
  const window: { tavern?: object } & typeof events = { ...events }
  runInNewContext(prelude, { window, document: events })
  assert.deepEqual([...CLIENT_MEMBERS].sort(), Object.keys(window.tavern!).sort())
})
