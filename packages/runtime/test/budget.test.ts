// The window's budget (budget.ts): the lesser of what the narrate model holds and the player's ceiling, the story's own
// over the install's over the default; raising either brings back the history that fits at once.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { windowBudget, WINDOW_DEFAULTS } from "../src/budget.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"

test("the model holds its context less the reply's and the turn's room; the player's ceiling holds when it is lower", () => {
  assert.deepEqual(windowBudget(), {
    ceiling: WINDOW_DEFAULTS.ceiling,
    prewarm: 32_000,
    keep: WINDOW_DEFAULTS.keep,
    stride: WINDOW_DEFAULTS.stride,
    model: 112_000,
    player: 48_000,
    from: "default",
    binds: "player",
  })
  const big = { contextTokens: 1_000_000 }
  assert.deepEqual(
    [windowBudget(big).ceiling, windowBudget(big, { install: { ceiling: null } }).ceiling],
    [48_000, 984_000],
    "a 1M model buys a longer memory once the player leaves it to the model",
  )
  // a model that says its output keeps that much for the reply; a small one keeps half its context
  assert.equal(
    windowBudget({ contextTokens: 200_000, maxOutputTokens: 64_000 }, { install: { ceiling: null } }).ceiling,
    128_000,
  )
  assert.deepEqual(
    [16_000, 32_000].map((contextTokens) => {
      const b = windowBudget({ contextTokens })
      return [b.ceiling, b.binds]
    }),
    [
      [8_000, "model"],
      [16_000, "model"],
    ],
  )
  // the story's own over the install's over the default; null leaves it to the model
  const install = { ceiling: 20_000 }
  assert.deepEqual(
    [
      windowBudget({}, { install }),
      windowBudget({}, { install, story: { ceiling: 30_000 } }),
      windowBudget({}, { install, story: { ceiling: null } }),
      windowBudget({}, { install, story: null }),
    ].map((b) => [b.ceiling, b.from, b.binds]),
    [
      [20_000, "install", "player"],
      [30_000, "story", "player"],
      [112_000, "story", "model"],
      [20_000, "install", "player"],
    ],
  )
  assert.equal(windowBudget({}, { install: { ceiling: 112_000 } }).binds, "player", "where they meet, the player's")
  assert.equal(windowBudget({}, { install: { ceiling: 9_000 } }).prewarm, 6_000)
})

const turns = (n: number): Turn[] =>
  Array.from({ length: n }, (_, i) => ({
    id: NodeId.make(i),
    parent: i === 0 ? null : NodeId.make(i - 1),
    input: { text: `line ${i}` },
    theaters: {},
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "word ".repeat(400) }],
  }))

test("raising either source brings back the history that fits at once", () => {
  const path = turns(60)
  const entries = projectModelTranscript(path)
  const kept = (b: ReturnType<typeof windowBudget>) =>
    resolveDeterministicWindow(entries, new Map(), 0, b).entries.length
  // the player's ceiling: nothing stored, so the next fold keeps more
  const small = { contextTokens: 128_000 }
  const [tight, roomy] = [10_000, 40_000].map((ceiling) => kept(windowBudget(small, { install: { ceiling } })))
  assert.ok(roomy > tight)
  // the model's: a player leaving it to the model gets what a larger one holds
  const free = { install: { ceiling: null } }
  const [narrow, wide] = [24_000, 1_000_000].map((contextTokens) => kept(windowBudget({ contextTokens }, free)))
  assert.ok(wide > narrow)
  assert.equal(wide, entries.length)
  // and back down again, to the same cut as before
  assert.equal(kept(windowBudget(small, { install: { ceiling: 10_000 } })), tight)
})
