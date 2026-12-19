import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The card page's chips and opening lines on the fixture cards' shapes: a fiction label is not a chip, a hidden
// field is not a state, an opening's tag prefers the route it sets.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { parseCard } from "@effect-tavern/runtime/support/author.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { admitsOpening, chips, firstLine, openingTag, openingTags } from "../src/manifest.ts"
import { activeStoryMatchesCard } from "../src/card-view.ts"
import { galleryReadsEvent, resolveGallery } from "../src/media.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { makeStoryRow } from "./fixtures.ts"
import { assetsOf } from "./media-fixtures.ts"

const view = (over: Partial<CardView>): CardView => ({
  id: CardId.make("t"),
  title: "t",
  origin: { via: "file" },
  greetings: [],
  guard: 0,
  lore: { entries: 0, layers: 0 },
  tokens: { head: 0 },
  facets: {
    hasPlayerCharacter: true,
    fields: false,
    logic: false,
    theaters: false,
    lore: false,
    openings: false,
    tokens: 0,
  },
  fiction: [],
  local: { id: "local", name: "local", card: CardId.make("t") },
  pack: null,
  persona: null,
  personaChoice: "follow" as const,
  follows: null,
  layer: {
    frame: [],
    tail: [],
    theaters: [],
    entries: [],
    lexicon: [],
    snippets: [],
    format: [],
    names: {},
    holes: [],
    dropped: [],
  },
  timelineKey: "",
  ...over,
})
const state = (properties: Record<string, unknown>) => ({ schema: { type: "object", properties }, initial: {} })
const ri = view({
  fiction: [
    { id: "ri", label: "理" },
    { id: "band-20", label: "理（好感 20–40）", when: { path: "好感度", op: "gte", value: 20 } },
    { id: "examples" },
  ],
  state: state({ 好感度: { type: "integer" }, 恋人: { type: "boolean", "x-hidden": true } }),
})
test("a card's chips name its mode and what it tracks", () => {
  assert.deepEqual(chips(ri), [{ label: "参与模式" }, { label: "状态", items: ["好感度"] }]) // no module label, no hidden field
  assert.deepEqual(
    chips(view({ hasPlayerCharacter: false, facets: { ...view({}).facets, hasPlayerCharacter: false } })),
    [{ label: "作者模式" }],
  ) // nothing tracked
})

test("each mechanism the card has, in the shelf's words (no card tags: the player's words are Local.tags, #133)", () => {
  assert.deepEqual(
    chips(view({ facets: { ...view({}).facets, openings: true } })).map((c) => c.label),
    ["参与模式", "多开场"],
  )
})

test("what each chip lists when tapped: fields by label, the lore's size, the openings' count", () => {
  const all = chips(
    view({
      greetings: [{ text: "a" }, { text: "b" }, { text: "c" }],
      lore: { entries: 4, layers: 7 },
      facets: { ...view({}).facets, fields: true, lore: true, openings: true },
      state: state({ hp: { type: "integer", "x-label": "体力" }, gold: { type: "integer" } }),
    }),
  )
  assert.equal(all[0]?.items, undefined) // the mode chip lists nothing: a plain pill
  assert.deepEqual(
    all.slice(1).map((c) => [c.label, c.items]),
    [
      ["状态", ["体力", "gold"]],
      ["线索", ["4 条", "7 层"]],
      ["多开场", ["3 个开场白"]],
    ],
  )
  const yandao = view({
    state: state({
      局势: { type: "integer" },
      起点: { type: "string", enum: ["平静", "血案"] },
      暗线: { type: "string", "x-hidden": true },
    }),
  })
  const route = {
    text: "x",
    patches: [
      { op: "replace", path: "/局势", value: 7 },
      { op: "replace", path: "/起点", value: "血案" },
      { op: "replace", path: "/暗线", value: "内鬼" },
    ],
    events: ["冲突:升级"],
  } as const
  assert.equal(openingTag(yandao, route), "起点 = 血案")
  assert.deepEqual(openingTags(yandao, route), ["起点 = 血案", "局势 = 7"]) // a hidden field is no tag
  assert.equal(openingTag(yandao, { text: "x", patches: [{ op: "replace", path: "/局势", value: 7 }] }), "局势 = 7")
  assert.equal(openingTag(yandao, { text: "x" }), undefined)
  // a hidden field inside a nullable object is no tag either, nor a part of the value an opening writes whole
  const lair = view({
    state: state({
      boss: {
        anyOf: [
          {
            type: "object",
            properties: { name: { type: "string" }, lair: { type: "string", "x-hidden": true } },
            additionalProperties: false,
          },
          { type: "null" },
        ],
      },
    }),
  })
  const den = {
    text: "x",
    patches: [
      { op: "replace", path: "/boss", value: { name: "狼王", lair: "北岭" } },
      { op: "replace", path: "/boss/lair", value: "南岭" },
    ],
  } as const
  assert.deepEqual(openingTags(lair, den), ['boss = {"name":"狼王"}'])
  assert.equal(admitsOpening(yandao, bloody, ""), true)
  assert.equal(admitsOpening(yandao, bloody, "盐津 血案"), true) // matches across prose and state tag
  assert.equal(admitsOpening(yandao, bloody, "盐津 -血案"), false) // `-` negates
  assert.equal(admitsOpening(yandao, bloody, "平静"), false)
  assert.equal(firstLine("  黄昏。盐津镇的石板街上\r\n第二段"), "黄昏。盐津镇的石板街上")
  assert.equal(firstLine("**午后的阳光**从彩绘玻璃窗渗入\n\n*第二段*"), "午后的阳光从彩绘玻璃窗渗入")
  assert.ok(chips(view({ state: full.state! })).some((c) => c.label === "状态" && c.items?.includes("体力")))
})

const bloody = { text: "黄昏。盐津镇的石板街上", patches: [{ op: "replace", path: "/起点", value: "血案" }] } as const

test("Card gallery derivations on `samples/ferry/ferry.yaml` + story-match guard", () => {
  // Card gallery derivations on `samples/ferry/ferry.yaml` + story-match guard (`activeStoryMatchesCard`) + `{ event }` check
  const ferryYaml = readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")
  const ferryCard = validateCard(parseCard(ferryYaml)).card!
  const { meta: ferryMeta, ...ferryProj } = cardView(ferryCard)
  const ferryView: CardView = {
    ...ferryMeta,
    ...ferryProj,
    assets: assetsOf(ferryCard.catalogs),
    local: { id: "local", name: "渡口", card: CardId.make("ferry") },
    origin: { via: "file" },
    pack: null,
    persona: null,
    personaChoice: "follow" as const,
    follows: null,
  }
  assert.equal(galleryReadsEvent(ferryView), false)
  assert.equal(
    galleryReadsEvent(
      view({
        media: { gallery: ["cg"] },
        catalogs: [
          {
            id: "cg",
            baseUrl: "https://media.tavern.example/cg",
            items: [{ id: "bell", when: { event: "渡船:解缆" }, variants: ["bell.webp"] }],
          },
        ],
      }),
    ),
    true,
  )
  const staticFerry = resolveGallery(ferryView)
  assert.deepEqual(
    [staticFerry.unlockedCount, staticFerry.revealedCount, staticFerry.totalCount, staticFerry.hasGated],
    [2, 2, 6, true],
  )
  assert.deepEqual(
    staticFerry.catalogs.map((c) => c.id),
    ["crossings", "ferryman"],
  )
  assert.equal(
    staticFerry.items.every((item) => (item.masked ? item.url === undefined : !!item.url?.startsWith("/__media/"))),
    true,
  )
  const runningFerryLib = { current: StoryId.make(1), stories: [storyRow(1, "ferry"), storyRow(2, "other")] }
  assert.equal(activeStoryMatchesCard("ferry", runningFerryLib), true)
  // Shelf card browse over an open story of another card must NOT match (`other` browsed while `ferry` story 1 is open)
  assert.equal(activeStoryMatchesCard("other", runningFerryLib), false)
  assert.equal(activeStoryMatchesCard("ferry", { current: null, stories: runningFerryLib.stories }), false)
})

const storyRow = (id: number, cardId: string): StoryRow =>
  makeStoryRow({ id: StoryId.make(id), card: CardId.make(cardId), turns: 2 })
