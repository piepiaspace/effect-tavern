// The recent transcript's budget (budget.ts): the lesser of the player's ceiling and the room the narrate model leaves
// for history beside the rest of the request, each known or none; raising either brings back the history that fits.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { APP_DEFAULT_RECENT_TOKENS, WINDOW_STRIDE_TOKENS, windowBudget } from "../src/budget.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"

test("nothing declared and no ceiling: no bound at all, and nothing made up", () => {
  assert.deepEqual(windowBudget(), {
    ceiling: null,
    stride: WINDOW_STRIDE_TOKENS,
    modelContext: null,
    reservedOut: 0,
    nonHistory: 0,
    modelRoom: null,
    player: null,
    from: "default",
    binds: "none",
  })
  // a model that declares no context stays unknown, whatever the request carries
  assert.deepEqual(
    [windowBudget({ maxOutputTokens: 8_000 }, {}, 50_000).modelRoom, windowBudget({}, {}, 9).ceiling],
    [null, null],
  )
  // the app's default is the caller's to bring, and JSON carries every bound as itself
  const app = windowBudget({}, { defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  assert.deepEqual([app.ceiling, app.from, app.binds], [64_000, "default", "player"])
  assert.deepEqual(JSON.parse(JSON.stringify(windowBudget())), windowBudget())
})

test("the model's room is its context less its declared output and what the request carries beside the history", () => {
  const m = { contextTokens: 200_000, maxOutputTokens: 64_000 }
  assert.deepEqual(
    [0, 30_000, 500_000].map((nonHistory) => windowBudget(m, {}, nonHistory).modelRoom),
    [136_000, 106_000, 0],
  )
  // no output declared keeps no reply room: no 20% made up
  assert.equal(windowBudget({ contextTokens: 128_000 }).modelRoom, 128_000)
  assert.deepEqual(
    [
      windowBudget(m, { install: { ceiling: null } }, 30_000),
      windowBudget(m, { install: { ceiling: 48_000 } }, 30_000),
      windowBudget(m, { install: { ceiling: 106_000 } }, 30_000),
      windowBudget(m, { install: { ceiling: 120_000 } }, 30_000),
    ].map((b) => [b.ceiling, b.player, b.from, b.binds]),
    [
      [106_000, null, "install", "model"],
      [48_000, 48_000, "install", "player"],
      [106_000, 106_000, "install", "player"],
      [106_000, 120_000, "install", "model"],
    ],
    "the lesser holds; where they meet, the player's",
  )
  // the install's setting stands over the default, a cleared one included
  assert.equal(windowBudget({}, { install: { ceiling: null }, defaultCeiling: 64_000 }).ceiling, null)
  assert.equal(windowBudget({}, { install: { ceiling: 20_000 }, defaultCeiling: 64_000 }).ceiling, 20_000)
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
  const kept = (b: ReturnType<typeof windowBudget>) => resolveDeterministicWindow(entries, b).entries.length
  // the player's ceiling: nothing stored, so the next cut keeps more
  const small = { contextTokens: 128_000 }
  const [tight, roomy] = [10_000, 30_000].map((ceiling) => kept(windowBudget(small, { install: { ceiling } })))
  assert.ok(roomy > tight)
  // the model's: a player who set none gets what a larger one has room for
  const free = { install: { ceiling: null } }
  const [narrow, wide] = [24_000, 1_000_000].map((contextTokens) => kept(windowBudget({ contextTokens }, free)))
  assert.ok(wide > narrow)
  assert.equal(wide, entries.length)
  // what the request carries beside the history only ever narrows it
  assert.ok(kept(windowBudget({ contextTokens: 24_000 }, free, 8_000)) <= narrow)
  // and back down again, to the same cut as before
  assert.equal(kept(windowBudget(small, { install: { ceiling: 10_000 } })), tight)
})
