import { test } from "vite-plus/test"
import { CardId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// stories.ts: the card's four rows (starred first, the open one kept in view), the preview a row carries, the search's
// match over title and hits, the marks it cuts, the cleanup's quick picks.
import assert from "node:assert/strict"
import {
  ago,
  empty,
  matches,
  personaLine,
  personaDisplayName,
  pieces,
  preview,
  ranked,
  shown,
  turnLabel,
  unnamed,
  type Hit,
} from "../src/stories.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { makeStoryRow } from "./fixtures.ts"

const row = (id: number, p: Partial<StoryRow> = {}): StoryRow =>
  makeStoryRow({
    id: StoryId.make(id),
    card: CardId.make("wuxia"),
    updated: 100 - id, // newest first, as the listing comes
    turns: 1,
    last: { text: `line ${id}` },
    ...p,
  })
const rows = [row(1), row(2, { starred: true }), row(3), row(4), row(5, { starred: true, title: "五" }), row(6)]
test("starred stories come first, each group newest first", () => {
  assert.deepEqual(
    ranked(rows).map((s) => s.id),
    [2, 5, 1, 3, 4, 6],
  ) // starred first, each group newest first
  assert.deepEqual(
    shown(rows, 1).map((s) => s.id),
    [2, 5, 1, 3],
  )
  assert.deepEqual(
    shown(rows, 6).map((s) => s.id),
    [2, 5, 1, 6],
  ) // the open story below the cut takes the last row
  assert.deepEqual(
    shown(rows, undefined).map((s) => s.id),
    [2, 5, 1, 3],
  )
  assert.deepEqual(
    shown(rows.slice(0, 3), 3).map((s) => s.id),
    [2, 1, 3],
  ) // fewer than four: all of them
  assert.equal(preview(row(1)), "line 1")
  assert.equal(preview(row(1, { last: { text: "  ", note: "慢一点" } })), "场外：慢一点")
  assert.equal(preview(row(1, { last: { text: "" } })), null)
  assert.equal(preview(row(1, { last: null, turns: 0 })), null)
  const hits = new Map<number, Hit>([[3, { id: StoryId.make(3), turn: 2, kind: "reply", text: "…雨…", count: 1 }]])
  assert.deepEqual(
    rows.map((s) => matches(s, "", hits)),
    [true, true, true, true, true, true],
  )
  assert.deepEqual(
    rows.map((s) => matches(s, "雨", hits)),
    [false, false, true, false, false, false],
  ) // the server's hit
  assert.deepEqual(
    rows.map((s) => matches(s, " 五 ", new Map())),
    [false, false, false, false, true, false],
  ) // the title, trimmed (the hits are the query's own: none here)
  assert.equal(matches(row(9, { title: "Rainy Night" }), "rainy", new Map()), true)
  // a conversation nobody named is listed by the line it opened on, and found by it
  const opened = { id: StoryId.make(9), title: null, first: { text: "看看当前工作环境\n第二行" } }
  assert.deepEqual([matches(opened, "工作环境", new Map()), matches(opened, "第二行", new Map())], [true, false])
  assert.deepEqual(pieces("the rain in Spain", "ain"), [
    { text: "the r", hit: false },
    { text: "ain", hit: true },
    { text: " in Sp", hit: false },
    { text: "ain", hit: true },
  ])
  assert.deepEqual(pieces("Rain", "rain"), [{ text: "Rain", hit: true }])
  assert.deepEqual(pieces("no hit", "x"), [{ text: "no hit", hit: false }])
  assert.deepEqual(pieces("as is", "  "), [{ text: "as is", hit: false }])
  assert.deepEqual(pieces("İstanbul", "stan"), [
    { text: "İ", hit: false },
    { text: "stan", hit: true },
    { text: "bul", hit: false },
  ]) // only ASCII folds, so the marks land where the text is
  assert.deepEqual(pieces("Ärger", "ärger"), [{ text: "Ärger", hit: false }]) // as the server would not match it either
  assert.equal(matches(row(9, { title: "Ärger" }), "ärger", new Map()), false)
  const now = new Date(2026, 9, 31, 22, 55, 12).getTime()
  assert.deepEqual(
    [ago(now, now), ago(now - 16 * 6e4, now), ago(now - 3 * 864e5, now)],
    ["2026/10/31 22:55:12", "2026/10/31 22:39:12", "2026/10/28"],
  )
  assert.deepEqual(rows.map(empty), [false, false, false, false, false, false])
  assert.equal(empty(row(7, { turns: 0 })), true)
  assert.deepEqual(rows.map(unnamed), [true, false, true, true, false, true]) // starred or named is kept
  assert.deepEqual([turnLabel({ ...hits.get(3)!, turn: 0 }), turnLabel(hits.get(3)!)], ["开场白", "第 2 轮"])
  const people = [{ id: PersonaId.make("monk"), name: "   ", text: " 你是行脚僧。途经此地。" }]
  assert.equal(personaDisplayName(people[0]), "你是行脚僧。")
  assert.equal(personaDisplayName({ name: "", text: "" }), "未命名人设")
  assert.equal(personaDisplayName({ name: " 阿青 ", text: "青城人。" }), "阿青")
  // the card's own persona by its label, one of the player's by its name, and no one for none, a lost one or no choice
  const monk = { kind: "persona", id: PersonaId.make("monk") } as const
  assert.equal(personaLine(people, { kind: "card" }, "守夜人"), "守夜人")
  assert.equal(personaLine(people, monk, "守夜人"), "你是行脚僧。")
  assert.deepEqual(
    [{ kind: "none" } as const, { ...monk, id: PersonaId.make("gone") }, undefined].map((choice) =>
      personaLine(people, choice, "守夜人"),
    ),
    ["不用人设", "不用人设", "不用人设"],
  )
})
