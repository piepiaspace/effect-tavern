// StorybookSpec schema, static graph validator, and `validateCard` integration (#343).
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { validateCard } from "../src/author.ts"
import { checkStorybook, decodeStorybook, startKnots, storybookSummary, type StorybookSpec } from "../src/storybook.ts"
import { chat } from "./cards/index.ts"

const validBook: StorybookSpec = decodeStorybook({
  knots: [
    {
      id: "opening",
      kind: "start",
      title: "涵玉殿辞行",
      brief: "师门议事将散，师兄暗中递来一封密信。",
      diverts: [
        { to: "road", cue: "主角收下密信并离开山门" },
        { to: "stay", when: { path: "/bond", op: "gte", value: 3 } },
      ],
    },
    {
      id: "road",
      kind: "beat",
      title: "官道夜雨",
      brief: "驿道雨急，茶棚里有人打听江南旧案。",
      diverts: [{ to: "finale", cue: "抵达越州苦竹岭" }],
    },
    {
      id: "stay",
      kind: "beat",
      title: "留山密谈",
      brief: "夜深人静，师兄在偏殿吐露旧案端倪。",
      diverts: [{ to: "finale", cue: "决定动身下山" }],
    },
    {
      id: "finale",
      kind: "end",
      title: "苦竹岭重逢",
      brief: "竹林深处，故人旧约终于揭晓。",
    },
  ],
})

test("valid branching/converging storybook passes checkStorybook and validateCard", () => {
  assert.deepEqual(checkStorybook(validBook), [])
  assert.deepEqual(startKnots(validBook), ["opening"])
  assert.deepEqual(storybookSummary(validBook), {
    total: 4,
    starts: ["涵玉殿辞行"],
    ends: 1,
  })
  const checked = validateCard({ ...chat, storybook: validBook })
  const errors = checked.diagnostics.filter((d) => d.level === "error")
  assert.deepEqual(errors, [])
})

test("checkStorybook catches missing start/end, duplicate ids, missing targets, unreachable islands, and dead ends", () => {
  const noEnd = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "a", kind: "start", title: "A", brief: "start", diverts: [{ to: "b" }] },
        { id: "b", kind: "beat", title: "B", brief: "loop", diverts: [{ to: "a" }] },
      ],
    }),
  )
  assert.ok(noEnd.some((d) => d.message.includes('kind "end"')))

  const islandAndDeadEnd = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "e" }, { to: "trap" }] },
        { id: "trap", kind: "beat", title: "Trap", brief: "dead end" },
        { id: "island", kind: "beat", title: "Island", brief: "unreachable", diverts: [{ to: "e" }] },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(islandAndDeadEnd.some((d) => d.path === "storybook.knots.island" && d.message.includes("not reachable")))
  assert.ok(islandAndDeadEnd.some((d) => d.path === "storybook.knots.trap" && d.message.includes("no path to any end")))

  const badTarget = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "ghost" }] },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(badTarget.some((d) => d.path === "storybook.knots.s.diverts[0].to" && d.message.includes("does not exist")))

  const dupId = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "e" }] },
        { id: "s", kind: "end", title: "Dup", brief: "dup" },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(dupId.some((d) => d.message.includes('duplicate knot id "s"')))
})

test("validateCard checks storybook when conditions against card.state", () => {
  const withBadCond = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "Start",
        brief: "start",
        diverts: [{ to: "e", when: { path: "/nonexistent_field", op: "gte", value: 1 } }],
      },
      { id: "e", kind: "end", title: "End", brief: "done" },
    ],
  })
  const checked = validateCard({ ...chat, storybook: withBadCond })
  assert.ok(
    checked.diagnostics.some(
      (d) => d.rule === "state-path" && d.path === "storybook.knots.s.diverts[0].when" && d.level === "error",
    ),
  )
})
