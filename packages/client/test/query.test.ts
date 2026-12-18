import { test } from "vite-plus/test"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
// query.ts: the shelf's search terms (plain, `#tag`, `#facet`, `-` negation, AND across terms) over GET /cards rows
// and the player's words (`Local.tags`), the plain words the rows mark, and the tag edits (retag, spare, withTags;
// renameTag, dropTag, tagCounts for the tag manager) (stories.ts `pieces` over several words). Under Bun the locale is zh-CN.
import assert from "node:assert/strict"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import {
  admits,
  dropTag,
  facetCounts,
  facetsWanted,
  isFacet,
  MAX_TAGS,
  parse,
  plain,
  renameTag,
  retag,
  spare,
  tagCounts,
  tagsOfLocals,
  withTags,
  type TagsMap,
} from "../src/query.ts"
import type { CardRow as ShelfCard } from "@effect-tavern/runtime/src/library.ts"
import { pieces } from "../src/stories.ts"
import en from "../src/locales/en.ts"
import zh from "../src/locales/zh-CN.ts"

const off = {
  hasPlayerCharacter: true,
  fields: false,
  logic: false,
  theaters: false,
  lore: false,
  openings: false,
  tokens: 9,
} as const
const origin = { via: "file" } as const
const shelf: ShelfCard[] = [
  {
    id: CardId.make("wuxia"),
    title: "竹林",
    summary: "苦竹岭的剑客",
    facets: { ...off, fields: true, lore: true },
    origin,
  },
  { id: CardId.make("banxing"), title: "伴星 Star", facets: off, origin },
  { id: CardId.make("yandao"), title: "盐道", facets: { ...off, hasPlayerCharacter: false, openings: true }, origin },
  { id: CardId.make("table"), title: "表里", origin }, // a row with no facets
]
const tags: Record<string, string[]> = { wuxia: ["武侠", "对峙"], banxing: ["日常"] } // the player's, per card
const ids = (q: string) => shelf.filter((c) => admits(c, parse(q), tags[c.id])).map((c) => c.id)

test("plain words match title, summary and tags", () => {
  assert.deepEqual(ids(""), ["wuxia", "banxing", "yandao", "table"]) // empty query: every card
  assert.deepEqual(ids("   - # "), ["wuxia", "banxing", "yandao", "table"]) // bare marks are no terms
  assert.deepEqual(ids("star"), ["banxing"]) // plain, ASCII folded, over the title
  assert.deepEqual(ids("剑客"), ["wuxia"]) // plain over the summary
  assert.deepEqual(ids("对"), ["wuxia"]) // plain over a tag, by substring
  assert.deepEqual(ids("#对"), []) // `#` is exact
  assert.deepEqual(ids("#日常"), ["banxing"]) // a player's word
  assert.deepEqual(ids("#状态"), ["wuxia"]) // a facet's word
  assert.deepEqual(ids("#作者模式"), ["yandao"]) // the mode facet
  assert.deepEqual(ids("#参与模式"), ["wuxia", "banxing"])
  assert.deepEqual(ids("#多开场"), ["yandao"])
  assert.deepEqual(ids("-#状态"), ["banxing", "yandao", "table"]) // negated
  assert.deepEqual(ids("-竹"), ["banxing", "yandao", "table"])
  assert.deepEqual(ids("#参与模式 -#武侠"), ["banxing"]) // AND across terms
  assert.deepEqual(ids("#线索 star"), [])
})

test("the facet panel stays open over `#` terms alone or a `#…` being typed; a plain word closes it", () => {
  assert.deepEqual(["", "#作者模式 -#状态 ", "竹 #", "竹 #作", "竹", "#作者模式 竹"].map(facetsWanted), [
    true,
    true,
    true,
    true,
    false,
    false,
  ])
})

test("the facet panel: system facets and the player's tags in separate groups", () => {
  // the facet panel: system facets and the player's tags in separate groups, each with how many admitted rows carry it
  assert.deepEqual(
    facetCounts(
      shelf.filter((c) => admits(c, [], tags[c.id], ["参与模式"])),
      (id) => tags[id] ?? [],
    ),
    {
      facets: [
        ["参与模式", 2],
        ["状态", 1],
        ["线索", 1],
      ],
      tags: [
        ["武侠", 1],
        ["对峙", 1],
        ["日常", 1],
      ],
    },
  )
  assert.deepEqual([isFacet("参与模式"), isFacet("状态"), isFacet("武侠")], [true, true, false])
})

test("only the plain, positive words are marked; several at once", () => {
  assert.deepEqual(plain(parse("Star #日常 -盐 竹")), ["star", "竹"])
  assert.deepEqual(pieces("竹林 Star", ["star", "竹"]), [
    { text: "竹", hit: true },
    { text: "林 ", hit: false },
    { text: "Star", hit: true },
  ])
  assert.deepEqual(pieces("abc", ["ab", "abc"]), [{ text: "abc", hit: true }]) // the longest at one place
})

test("a facet's word is one `#` token in either locale: no whitespace in it", () => {
  for (const d of [zh, en])
    for (const [k, w] of Object.entries(d.card))
      if (/^(facet|mode|specState)/.test(k)) assert.doesNotMatch(w, /\s/, `${k}: ${w}`)
})

test("the tag edits on `Local` and `TagsMap`: trimmed, deduped, an empty list drops the card's key", () => {
  const loc0: Local = { id: "local", name: "local", card: CardId.make("wuxia"), tags: ["武侠"] }
  assert.deepEqual(withTags(loc0, (ws) => [...ws, " 对峙 ", "武侠", ""]).tags, ["武侠", "对峙"])
  assert.equal(withTags(loc0, () => []).tags, undefined)
  assert.equal(withTags(loc0, () => ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]).tags?.length, MAX_TAGS)
  assert.deepEqual(
    tagsOfLocals({ wuxia: loc0, banxing: { id: "local", name: "local", card: CardId.make("banxing") } }),
    {
      wuxia: ["武侠"],
    },
  )
  assert.deepEqual(
    retag(me, "wuxia", (ws) => [...ws, " 对峙 ", "武侠", ""]),
    { wuxia: ["武侠", "对峙"] },
  )
  assert.deepEqual(
    retag(me, "banxing", (ws) => [...ws, "日常"]),
    { wuxia: ["武侠"], banxing: ["日常"] },
  )
  assert.equal(
    retag(me, "wuxia", () => []),
    undefined,
  )
  assert.deepEqual(spare(all, "banxing", ""), ["对峙", "Noir"])
  assert.deepEqual(spare(all, "banxing", "no"), ["Noir"]) // folded substring
  assert.deepEqual(spare(undefined, "banxing", ""), [])
  assert.deepEqual(spare({ wuxia: ["1", "2", "3", "4", "5", "6", "7", "8"], banxing: ["9"] }, "wuxia", ""), [])
  assert.deepEqual(renameTag(lib, "对峙", " 冲突 "), {
    wuxia: ["武侠", "冲突"],
    banxing: ["冲突", "日常"],
    yandao: ["日常"],
  })
  assert.deepEqual(renameTag(lib, "对峙", "日常"), { wuxia: ["武侠", "日常"], banxing: ["日常"], yandao: ["日常"] })
  assert.deepEqual(renameTag(lib, "对峙", "  "), lib) // an empty name changes nothing
  assert.deepEqual(dropTag(lib, "日常"), { wuxia: ["武侠", "对峙"], banxing: ["对峙"] })
  assert.equal(dropTag(dropTag(dropTag(lib, "日常"), "对峙"), "武侠"), undefined)
  assert.deepEqual(tagCounts(lib)[0], ["对峙", 2]) // most cards first
  assert.deepEqual(tagCounts({ a: ["b"], c: ["a"] }), [
    ["a", 1],
    ["b", 1],
  ]) // ties by word
  assert.deepEqual(tagCounts(undefined), [])
})

const me: TagsMap = { wuxia: ["武侠"] }

// what one tap attaches: the player's words elsewhere, not on this card, filtered by the field
const all = { wuxia: ["武侠", "对峙"], banxing: ["日常", "武侠"], yandao: ["Noir"] }

// the tag manager's ops over every card: rename merges into a word already on, drop empties keys
const lib: TagsMap = { wuxia: ["武侠", "对峙"], banxing: ["对峙", "日常"], yandao: ["日常"] }
