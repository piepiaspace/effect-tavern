import { test } from "vite-plus/test"
import { CardId, ProductId } from "../src/ids.ts"
// src/lint.ts: one bad card per rule, and the four fixture cards with every warning they carry listed.
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { lint } from "../src/lint.ts"
import { validateCard } from "../src/author.ts"
import { cardPaths } from "../src/paths.ts"
import { loadCard } from "./cards/index.ts"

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
  assert.ok(lint({ ...base, persona: {} }).some((d) => d.rule === "empty-persona"))
  assert.deepEqual(
    lint({ ...base, persona: { name: "张三", text: "" } }).filter((d) => d.path.startsWith("persona")),
    [],
  )
  assert.ok(lint({ ...base, names: { user: "张三" } }).some((d) => d.path === "names.user" && d.level === "error"))
})

test("unfilled-name: a hole the card gives no default, wherever its text is; `user` needs none", () => {
  const holed: Card = {
    ...base,
    names: { char: "依瑞丝" },
    persona: { text: "{{char}} 与 {{user}}，{{a}}" },
    director: { playbook: "让{{char}}把信交给{{courier}}。" },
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
    "warn lore.l.layers[0]: {{d}} has no default in the card's names",
    "warn lore.l.sections.map.title: {{dock}} has no default in the card's names",
    "warn greetings[0].text: {{c}} has no default in the card's names",
    "warn director.playbook: {{courier}} has no default in the card's names",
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
        schema: {
          type: "array",
          items: { type: "object", properties: { id: { type: "string", "x-catalog": "bad_url" } }, required: ["id"] },
        },
      },
      {
        id: ProductId.make("wrong_bgm"),
        text: "错曲目",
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
      "error bad-media-url catalogs.no_url",
      "error bad-media-variant catalogs.no_url.items.y.variants",
      "error bad-media-variant catalogs.no_url.items.z",
    ],
  )
})

// bad-view (#248): a view's bindings are resolved against the card, every problem is reported, each placed in its html
// or css block (line 1 is the block's first line).
test("bad-view (#248): a view's bindings are resolved against the card, every problem is reported", () => {
  const viewed: Card = {
    ...base,
    names: { char: "老艄公" },
    state: {
      schema: {
        type: "object",
        properties: {
          潮位: { type: "integer", minimum: 0, maximum: 3 },
          天气: { type: "string", enum: ["晴", "雨"] },
          boat: {
            type: "object",
            properties: {
              aboard: { type: "boolean" },
              moor: { type: "string", enum: ["岸边", "江心"] },
            },
            required: ["aboard", "moor"],
          },
          guests: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                age: { type: "integer" },
              },
              required: ["name", "age"],
            },
          },
        },
        required: ["潮位", "天气", "boat", "guests"],
      },
      initial: { 潮位: 1, 天气: "晴", boat: { aboard: false, moor: "岸边" }, guests: [] },
    },
    fiction: [
      { id: "moor", text: "船。", when: { path: "/boat/mor", is: "江心" } },
      { id: "fine", text: "岸。", when: { path: "/boat/moor", is: "岸边" } },
    ],
    theaters: [
      { id: ProductId.make("inner"), text: "心声" },
      {
        id: ProductId.make("board"),
        text: "面板",
        schema: {
          type: "object",
          properties: {
            hp: { type: "integer" },
            people: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  face: { type: "string", "x-catalog": "faces" },
                },
                required: ["name", "face"],
              },
            },
          },
          required: ["hp", "people"],
        },
      },
    ],
    catalogs: [
      { id: "faces", kind: "image", baseUrl: "https://x.example/", items: [{ id: "a", variants: ["a.png"] }] },
    ],
    views: [
      {
        id: "hud",
        residency: "latest",
        media: [{ id: "face", catalog: "faces" }],
        html: [
          '<div class="hud" data-var-tide="state.天气" data-attr-w="state.潮位">',
          '  <span data-text="state.潮立"></span>',
          '  <span data-text="潮位"></span>',
          '  <span data-text="state.boat"></span>',
          '  <ul data-each="state.boat.moor" data-as="m"><li data-text="m"></li></ul>',
          '  <ol data-each="state.guests" data-as="g"><li><span data-text="g.nmae"></span><span data-text="g.$num"></span><span data-var-age="g.age"></span></li></ol>',
          '  <span data-text="state.guests"></span>',
          '  <span data-text="theater.inner"></span><span data-text="theater.extra"></span>',
          '  <span data-text="names.char"></span><span data-text="names.villain"></span>',
          '  <span data-if="media.face"></span><span data-text="media.face.item"></span><span data-if="media.nope"></span>',
          '  <span data-text="value"></span>',
          "  <p>{{char}} {{getvar::hp}}</p>",
          '  <span data-if="state.潮位 < 2"></span>',
          '  <ul data-each="names.villain" data-as="v"></ul><b data-text="names.villain.foo"></b><i data-media="faces:theater.extra"></i>',
          "</div>",
        ].join("\n"),
      },
      {
        id: "turned",
        consumes: ["board"],
        html: [
          '<section data-if="state.boat.aboard">',
          '  <span data-text="hp"></span><span data-text="value.hp"></span><span data-var-hp="hp"></span>',
          '  <div data-each="people" data-as="p"><span data-text="p.name"></span><span data-media="faces:p.face"></span><span data-media="faces:p.name"></span></div>',
          "</section>",
        ].join("\n"),
      },
      {
        id: "broken",
        consumes: ["ghost", "inner"],
        html: '<div>a\n<p style="color: red">b</p><img src="x.png">',
        css: "p { color: red; }\np { background: url(https://x.example/a.png); }\n@font-face { font-family: x; }",
      },
    ],
  }
  const views = lint(viewed).filter((d) => d.rule === "bad-view")
  for (const d of views) assert.ok(!d.message.startsWith("Error"), d.message)
  // Core view diagnostics are caught with exact line:col and hints
  const hasView = (level: string, path: string, phrase: RegExp) =>
    assert.ok(
      views.some((d) => d.level === level && d.path === path && phrase.test(d.message)),
      `${level} ${path} ${phrase}\n${views.map((d) => `${d.level} ${d.path}: ${d.message}`).join("\n")}`,
    )
  hasView("error", "views.hud.html:1:18", /not a number/)
  hasView("error", "views.hud.html:2:9", /潮立/)
  hasView("error", "views.hud.html:3:9", /潮位/)
  hasView("error", "views.hud.html:4:9", /data-text cannot show/)
  hasView("error", "views.hud.html:5:7", /not a list|not an array/i)
  hasView("error", "views.hud.html:6:54", /nmae/)
  hasView("error", "views.hud.html:7:9", /data-text cannot show/)
  hasView("warn", "views.hud.html:8:48", /extra/)
  hasView("warn", "views.hud.html:9:45", /villain/)
  hasView("error", "views.hud.html:10:84", /nope is not a media slot/)
  hasView("error", "views.hud.html:11:9", /value is bound only/)
  hasView("error", "views.hud.html:12:6", /\{\{char\}\}/)
  hasView("error", "views.hud.html:12:15", /\{\{getvar::hp\}\}/)
  hasView("error", "views.hud.html:13:9", /is not a path/)
  hasView("error", "views.turned.html:3:116", /faces/)
  hasView("error", "views.broken.consumes[0]", /ghost/)
  hasView("error", "views.broken.html:1:1", /never closed/)
  hasView("error", "views.broken.html:2:4", /style is not allowed/)
  hasView("error", "views.broken.html:2:28", /<img> is not a view element/)
  hasView("error", "views.broken.css:2:17", /unsupported view CSS: url\(https:\/\/x\.example\/a\.png\)/)
  hasView("error", "views.broken.css:3:1", /unsupported view CSS: @font-face/)

  // A condition's /boat/mor typo is caught as state-path
  assert.ok(lint(viewed).some((d) => d.rule === "state-path" && d.path === "fiction.moor.when"))

  // A theater bound in media.illustrations is not consumable
  const drawn: Card = {
    ...viewed,
    theaters: [
      ...viewed.theaters!,
      {
        id: ProductId.make("cg"),
        text: "图",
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
    media: { illustrations: [{ theater: "cg" }] },
    views: [{ id: "v", consumes: ["cg"], html: "<p data-text='value.0.id'></p>" }],
  }
  assert.ok(
    lint(drawn).some(
      (d) => d.rule === "bad-view" && d.path === "views.v.consumes[0]" && d.message.includes("media.illustrations"),
    ),
  )

  // The fill button (#248): data-fill reads a scalar like data-text, and a view consuming a composer theater without data-fill is warned.
  const filled: Card = {
    ...viewed,
    theaters: [
      ...viewed.theaters!,
      {
        id: ProductId.make("options"),
        surface: "composer",
        text: "建议",
        schema: { type: "array", items: { type: "string" }, maxItems: 3 },
      },
      {
        id: ProductId.make("hints"),
        surface: "composer",
        text: "提示",
        schema: { type: "array", items: { type: "string" }, maxItems: 3 },
      },
    ],
    views: [
      {
        id: "picks",
        consumes: ["options"],
        html: '<ul data-each="value" data-as="opt"><li><button data-fill="opt" data-text="opt"></button></li></ul>',
      },
      {
        id: "rows",
        residency: "latest",
        html: [
          '<div data-each="state.guests" data-as="g">',
          '  <button data-fill="g.name">a</button><button data-fill="g.age">b</button><button data-fill="g.$num">c</button>',
          '  <button data-fill="g.nmae">d</button><button data-fill="g">e</button><button data-fill="state.guests">f</button>',
          "</div>",
        ].join("\n"),
      },
      {
        id: "mute",
        consumes: ["hints", "inner"],
        html: '<ul data-each="theater.hints" data-as="h"><li data-text="h"></li></ul>',
      },
    ],
  }
  const fillDiags = lint(filled).filter((d) => d.rule === "bad-view")
  assert.ok(
    fillDiags.some((d) => d.level === "error" && d.path === "views.rows.html:3:11" && d.message.includes("nmae")),
  )
  assert.ok(
    fillDiags.some((d) => d.level === "error" && d.path === "views.rows.html:3:48" && d.message.includes("data-fill")),
  )
  assert.ok(
    fillDiags.some((d) => d.level === "error" && d.path === "views.rows.html:3:80" && d.message.includes("data-fill")),
  )
  assert.ok(
    fillDiags.some(
      (d) => d.level === "warn" && d.path === "views.mute.html" && d.message.includes("surface: composer"),
    ),
  )
})

// The fixture cards (test/cards): no errors, and clean lint.
test("the template cards lint as expected", async () => {
  for (const name of ["wuxia", "banxing", "ri", "yandao"]) {
    const errors = lint(await loadCard(name)).filter((d) => d.level === "error")
    assert.deepEqual(errors, [], name)
  }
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
    views: [
      {
        id: "panel",
        consts: { actions: [{ name: "one" }, { label: "two" }] },
        html: '<span data-text="meta.heat.bandLabel"></span>',
      },
    ],
  })
  assert.ok(invalid.some((d) => d.rule === "state-band" && d.message.includes("high")))
  assert.ok(invalid.some((d) => d.rule === "band-gap"))
  assert.ok(invalid.some((d) => d.rule === "bad-view" && d.message.includes("uniform")))
})

test("These strings are data, including keys whose names are also schema keywords", () => {
  const row = { id: "A name", event: "An event", options: "Two words", path: "A path", key: "A key" }
  const card: Card = {
    ...base,
    views: [{ id: "panel", consts: { items: [row] }, html: '<p data-text="consts.items.0.id"></p>' }],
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
  const broken = lint({ ...card, views: [{ ...card.views![0], consts: { items: [{ id: "bad \ud800" }] } }] })
  assert.ok(broken.some((d) => d.rule === "broken-text" && d.path === "views[0].consts.items[0].id"))
})

test("dead fields, a band gap and bad views are reported", () => {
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
    views: [
      {
        id: "hud",
        html: '<p data-text="meta.heat.bandLabel"></p><p data-text="meta.heat.band.label"></p><p data-text="wat.x"></p>',
      },
    ],
  }
  const diagnostics = lint(card)
  assert.deepEqual(
    diagnostics.filter((d) => d.rule === "dead-field"),
    [],
  )
  assert.ok(diagnostics.some((d) => d.rule === "band-gap" && d.message.includes("3..5")))
  const viewErrors = diagnostics.filter((d) => d.rule === "bad-view")
  assert.equal(viewErrors.length, 2)
  assert.ok(viewErrors.some((d) => d.message.includes("has no key label") && d.hint?.includes("meta.heat.bandLabel")))
  assert.ok(
    viewErrors.some((d) => d.hint?.includes("meta.") && d.hint.includes("consts.") && d.hint.includes("derived.")),
  )
})
