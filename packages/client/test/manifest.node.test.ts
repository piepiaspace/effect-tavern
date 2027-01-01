import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The card page's chips and opening previews on the fixture cards' shapes: a fiction label is not a chip, a hidden
// field is not a state.
import assert from "node:assert/strict"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { media as mediaCard } from "../../runtime/test/cards/media.ts"
import { admitsOpening, chips, lead } from "../src/manifest.ts"
import { activeStoryMatchesCard } from "../src/card-view.ts"
import { galleryReadsEvent, resolveGallery } from "../src/media.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { makeCardView, makeChoices, makeStoryRow } from "./fixtures.ts"
import { assetsOf } from "./media-fixtures.ts"

const view = (over: Partial<CardView>): CardView =>
  makeCardView({
    id: CardId.make("t"),
    title: "t",
    local: { id: "local", name: "local", card: CardId.make("t") },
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
test("a card's chips name what it tracks", () => {
  assert.deepEqual(chips(ri), [{ label: "状态", items: ["好感度"] }]) // no module label, no hidden field
  assert.deepEqual(chips(view({})), []) // nothing tracked
})

test("each mechanism the card has, in the shelf's words (no card tags: the player's words are Local.tags, #133)", () => {
  assert.deepEqual(
    chips(view({ facets: { ...view({}).facets, openings: true } })).map((c) => c.label),
    ["多开场"],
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
  assert.deepEqual(
    all.map((c) => [c.label, c.items]),
    [
      ["状态", ["体力", "gold"]],
      ["线索", ["4 条", "7 层"]],
      ["多开场", ["3 个开场白"]],
    ],
  )
  assert.ok(chips(view({ state: full.state! })).some((c) => c.label === "状态" && c.items?.includes("体力")))
})

test("an opening is found by its title and its prose, and previews the prose's start", () => {
  const bloody = { title: "第一夜 · 血案", text: "黄昏。盐津镇的石板街上" }
  assert.equal(admitsOpening(bloody, ""), true)
  assert.equal(admitsOpening(bloody, "盐津 血案"), true) // across the title and the prose
  assert.equal(admitsOpening(bloody, "盐津 -血案"), false) // `-` negates
  assert.equal(admitsOpening(bloody, "平静"), false)
  assert.equal(lead("  黄昏。石板街上\r\n第二行\n\n**第三段**"), "黄昏。石板街上 第二行 第三段")
  assert.equal(lead("***\n\n# 第一章\n\n雨。"), "第一章 雨。")
  assert.ok(lead("长长的一段。\n\n".repeat(500)).length < 300)
})

test("Card gallery derivations on a card with gated pictures + story-match guard", () => {
  // Card gallery derivations + story-match guard (`activeStoryMatchesCard`) + `{ event }` check
  const { meta: mediaMeta, ...mediaProj } = cardView(mediaCard)
  const mediaView: CardView = {
    ...mediaMeta,
    ...mediaProj,
    assets: assetsOf(mediaCard.catalogs),
    local: { id: "local", name: "媒体测试卡", card: CardId.make("media") },
    origin: { via: "file" },
    choices: makeChoices(),
    own: { names: {}, theaters: [] },
  }
  assert.equal(galleryReadsEvent(mediaView), false)
  assert.equal(
    galleryReadsEvent(
      view({
        media: { gallery: ["cg"] },
        catalogs: [
          {
            id: "cg",
            baseUrl: "https://media.tavern.example/cg",
            items: [{ id: "bell", when: { event: "gate:open" }, variants: ["bell.webp"] }],
          },
        ],
      }),
    ),
    true,
  )
  const staticGallery = resolveGallery(mediaView)
  assert.deepEqual(
    [staticGallery.unlockedCount, staticGallery.revealedCount, staticGallery.totalCount, staticGallery.hasGated],
    [2, 2, 6, true],
  )
  assert.deepEqual(
    staticGallery.catalogs.map((c) => c.id),
    ["scenes", "figure"],
  )
  assert.equal(
    staticGallery.items.every((item) => (item.masked ? item.url === undefined : !!item.url?.startsWith("/__media/"))),
    true,
  )
  const runningLib = { current: StoryId.make(1), stories: [storyRow(1, "media"), storyRow(2, "other")] }
  assert.equal(activeStoryMatchesCard("media", runningLib), true)
  // Shelf card browse over an open story of another card must NOT match (`other` browsed while `media` story 1 is open)
  assert.equal(activeStoryMatchesCard("other", runningLib), false)
  assert.equal(activeStoryMatchesCard("media", { current: null, stories: runningLib.stories }), false)
})

const storyRow = (id: number, cardId: string): StoryRow =>
  makeStoryRow({ id: StoryId.make(id), card: CardId.make(cardId), turns: 2 })
