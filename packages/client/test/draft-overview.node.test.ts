import assert from "node:assert/strict"
import type { Schema } from "effect"
import { diffValues } from "@effect-tavern/runtime/src/catalog/merge.ts"
import { test } from "vite-plus/test"
import type { Change } from "../src/chat-diff.tsx"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { manuscriptOf } from "../src/manuscript.ts"
import { shelfOf } from "../src/pack.ts"
import { cardOutline, editOverview, lossOf } from "../src/draft-overview.ts"

type Json = { readonly [k: string]: Schema.Json }
const card: Json = {
  id: "ferry",
  title: "渡口",
  persona: { name: "夜客", text: "x".repeat(40) },
  fiction: [
    { id: "ferryman", label: "老艄公", text: "x".repeat(900) },
    { id: "guest", text: "x".repeat(300) },
  ],
  greetings: [
    { title: "候潮", text: "x".repeat(2015) },
    { title: "夜航", text: "x".repeat(800) },
    { text: "x".repeat(700) },
    { note: "雨落下来\n再写船", patches: [{ op: "add", path: "/rain", value: { text: "not prose" } }] },
    { title: "归岸", text: "x".repeat(600) },
  ],
  lore: [
    { id: "tide", title: "潮信", layers: ["x".repeat(100), "x".repeat(200)] },
    { id: "town", text: "x".repeat(50), sections: [{ id: "north", text: "x".repeat(150) }] },
  ],
  guard: ["不替玩家说话"],
  storybook: { knots: [{ id: "act-1", title: "第一幕", brief: "x".repeat(80) }] },
}
/** The overview of `after` as the server reports it: the catalog's own diff, each change in the client's spelling. */
const edited = (after: Json, before: Json = card) => {
  const changes = diffValues(before, after).map(({ path, before: from, after: to }): Change => ({
    path,
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
  }))
  return editOverview(changes, after)
}
const greetings = card["greetings"] as Json[]
const fiction = card["fiction"] as Json[]
const lore = card["lore"] as Json[]

test("an opening dropped and one cut short are read by count, by title and by length, and no other is matched", () => {
  const o = edited({
    ...card,
    greetings: [{ ...greetings[0], text: "y".repeat(565) }, greetings[1], { text: "y".repeat(650) }, greetings[4]],
  })
  assert.deepEqual(o.pieces, [
    {
      part: "greetings",
      from: 5,
      to: 4,
      same: 2,
      titled: [{ name: "候潮", from: 2015, to: 565 }],
      before: [
        { nth: 3, chars: 700 },
        { name: "雨落下来", nth: 4, chars: 8 },
      ],
      after: [{ nth: 3, chars: 650 }],
    },
  ])
  assert.deepEqual(lossOf(o), { greetings: 1, passages: 0, entries: 0, fields: [], shortened: 1, chars: 1450 + 50 + 8 })
})

test("two openings of one title are not told apart", () => {
  const twice = { ...card, greetings: [greetings[0], { ...greetings[0], text: "short" }] }
  const [openings] = edited({ ...twice, greetings: [{ ...greetings[0], text: "one left" }] }, twice).pieces
  assert.deepEqual(openings.titled, [])
  assert.deepEqual([openings.before.length, openings.after.length], [2, 1])
})

test("entries are counted by part, and what goes or shrinks is named with its length", () => {
  const o = edited({
    ...card,
    fiction: [
      { ...fiction[0], text: "y".repeat(400) },
      { id: "heron", text: "y".repeat(20) },
    ],
    lore: [
      { ...lore[1], sections: [{ id: "north", text: "y".repeat(140) }] },
      { ...lore[0], title: "潮汛", layers: ["x".repeat(100)] },
    ],
    storybook: { knots: [] },
  })
  assert.deepEqual(o.entries, [
    {
      part: "fiction",
      added: 1,
      changed: 1,
      reordered: false,
      removed: [{ name: "guest", chars: 300 }],
      shorter: [{ name: "老艄公", from: 900, to: 400 }],
    },
    {
      part: "lore",
      added: 0,
      changed: 2,
      reordered: true,
      removed: [],
      shorter: [
        { name: "潮汛", from: 300, to: 100 },
        { name: "town", from: 200, to: 190 },
      ],
    },
    {
      part: "storybook",
      added: 0,
      changed: 0,
      reordered: false,
      removed: [{ name: "第一幕", chars: 80 }],
      shorter: [],
    },
  ])
  assert.equal(o.chars, -500 - 300 + 20 - 200 - 10 - 80)
  assert.equal(lossOf(o)?.entries, 2)
})

test("a part taken out whole loses each of its entries, and a field taken out is named", () => {
  const { storybook: _storybook, persona: _persona, ...rest } = card
  const o = edited(rest)
  assert.deepEqual(o.entries[0]?.removed, [{ name: "第一幕", chars: 80 }])
  assert.deepEqual(o.fields, [{ field: "persona", did: "removed", size: { from: 40, to: 0 } }])
  assert.deepEqual(lossOf(o), { greetings: 0, passages: 0, entries: 1, fields: ["persona"], shortened: 0, chars: 120 })
})

test("an edit that only adds, rewords at the same length or touches no prose loses nothing", () => {
  const o = edited({
    ...card,
    title: "白沙渡",
    state: { schema: {}, initial: {} },
    greetings: [...greetings, { title: "晴江", text: "新" }],
    passages: [{ when: { all: [] }, text: "天亮了" }],
    fiction: [{ ...fiction[0], text: "y".repeat(900) }, fiction[1]],
  })
  assert.equal(lossOf(o), undefined)
  assert.deepEqual(
    o.fields.map((f) => [f.field, f.did]),
    [
      ["title", "changed"],
      ["state", "added"],
    ],
  )
  assert.deepEqual(
    o.pieces.map((p) => [p.part, p.from, p.to, p.same]),
    [
      ["greetings", 5, 6, 5],
      ["passages", 0, 1, 0],
    ],
  )
  assert.deepEqual(o.entries[0], {
    part: "fiction",
    added: 0,
    changed: 1,
    reordered: false,
    removed: [],
    shorter: [],
  })
})

test("a view's source is measured where it is listed and never counted as the card's prose", () => {
  const withView = { ...card, views: [{ id: "map", html: "x".repeat(500), css: "x".repeat(100) }] }
  const o = edited({ ...card, views: [{ id: "map", html: "x".repeat(200), css: "x".repeat(100) }] }, withView)
  assert.deepEqual(o.entries[0]?.shorter, [{ name: "map", from: 600, to: 300 }])
  assert.equal(o.chars, 0)
  assert.deepEqual(lossOf(o), { greetings: 0, passages: 0, entries: 0, fields: [], shortened: 1, chars: 0 })
})

test("an id with a slash in it is one entry", () => {
  const before = { ...card, fiction: [{ id: "a/b", text: "long enough" }] }
  const o = edited({ ...card, fiction: [{ id: "a/b", text: "short" }] }, before)
  assert.deepEqual(o.entries[0]?.shorter, [{ name: "a/b", from: 11, to: 5 }])
})

test("a new card is outlined by what it holds, and what it has none of is left out", () => {
  const o = cardOutline({
    ...card,
    lore: [
      { id: "a", text: "abc", activation: "always" },
      { id: "b", text: "abc", unlock: { any: [] } },
      { id: "c", text: "abc" },
    ],
    state: { schema: { properties: { tide: {}, rain: {} } }, initial: {} },
  })
  assert.deepEqual(
    o.greetings.map((g) => [g.name, g.nth, g.chars]),
    [
      ["候潮", 1, 2015],
      ["夜航", 2, 800],
      [undefined, 3, 700],
      ["雨落下来", 4, 8],
      ["归岸", 5, 600],
    ],
  )
  assert.deepEqual(o.lore, { always: 1, auto: 1, manual: 0, conditional: 1 })
  assert.deepEqual(o.parts, [
    { part: "fiction", count: 2, chars: 1200 },
    { part: "lore", count: 3, chars: 9 },
    { part: "state", count: 2, chars: 0 },
    { part: "storybook", count: 1, chars: 80 },
  ])
  assert.deepEqual(cardOutline(null).parts, [])
})

test("what one part gains does not hide what another loses", () => {
  const opening = edited({
    ...card,
    greetings: [
      { ...greetings[0], text: "y".repeat(10) },
      ...greetings.slice(1),
      { title: "新篇", text: "y".repeat(3000) },
    ],
  })
  assert.ok(opening.chars > 0)
  assert.deepEqual([lossOf(opening)?.shortened, lossOf(opening)?.chars], [1, 0])
  const entries = edited({
    ...card,
    persona: { name: "夜客", text: "x" },
    fiction: [
      { ...fiction[0], text: "x".repeat(5) },
      { ...fiction[1], text: "x".repeat(9000) },
    ],
  })
  assert.ok(entries.chars > 0)
  assert.equal(lossOf(entries)?.shortened, 2, "an entry and the persona")
})

test("an id is itself to the letter", () => {
  const before = {
    ...card,
    lore: [
      { id: " x ", text: "x".repeat(100) },
      { id: "x", text: "x".repeat(10) },
    ],
  }
  const [cut] = edited({ ...before, lore: [{ id: " x ", text: "x".repeat(40) }, before.lore[1]] }, before).entries
  assert.deepEqual(cut.shorter, [{ name: "x", from: 100, to: 40 }])
  const { lore: _, ...without } = before
  const [gone] = edited(without, before).entries
  assert.equal(gone.removed.length, 2)
  assert.deepEqual(edited({ ...before, lore: [] }, { ...before, lore: [{ id: "  ", text: "x" }] }).entries[0].removed, [
    { name: "  ", chars: 1 },
  ])
})

test("lore is counted on the shelf the workshop files it on", () => {
  const entries = [
    { id: "a", text: "x", activation: "always", unlock: { all: [] } },
    { id: "b", text: "x", activation: "always", offer: { any: [] } },
    { id: "c", text: "x" },
    { id: "d", text: "x", access: { model: false, player: true } },
    { id: "e", text: "x", activation: "always", unlock: { any: [] } },
    { id: "f", text: "x", condition: "入夜之后" },
    { id: "g", text: "x", condition: " " },
  ]
  assert.deepEqual(cardOutline({ ...card, lore: entries }).lore, { always: 2, auto: 2, manual: 1, conditional: 2 })
  const filed = manuscriptOf({ fiction: [], theaters: [], greetings: [], ...card, lore: entries } as unknown as Card)
  const shelves = filed.prompts.filter((p) => p.from?.kind === "lore").map(shelfOf)
  assert.deepEqual(shelves, ["always", "always", "auto", "manual", "conditional", "conditional", "auto"])
})
