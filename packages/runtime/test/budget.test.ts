// The recent transcript's budget (budget.ts): the lesser of the player's ceiling and the room the narrate model leaves
// for history beside the rest of the request, each known or none; raising either brings back the history that fits.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Exit, Schema, SchemaGetter } from "effect"
import { test } from "vite-plus/test"
import {
  APP_DEFAULT_RECENT_TOKENS,
  requestedBudget,
  WINDOW_STRIDE_TOKENS,
  windowBudget,
  WindowRequest,
} from "../src/budget.ts"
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

const edges = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
const anyNumber = Schema.Union([Schema.Number, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))]).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((n: number) => (Number.isInteger(n) && n >= 0 && n <= 5 ? edges[n] : n)),
    encode: SchemaGetter.transform((n: number) => n),
  }),
)
const bounds = {
  context: Schema.UndefinedOr(anyNumber),
  output: Schema.UndefinedOr(anyNumber),
  install: Schema.UndefinedOr(Schema.NullOr(anyNumber)),
  fallback: Schema.UndefinedOr(Schema.NullOr(anyNumber)),
  carried: anyNumber,
}
it.prop(
  "whatever a caller hands in, a budget carries only counts JSON holds as themselves, and the ceiling is the lesser",
  bounds,
  ({ context, output, install, fallback, carried }) => {
    const b = windowBudget(
      { contextTokens: context, maxOutputTokens: output },
      { ...(install !== undefined && { install: { ceiling: install } }), defaultCeiling: fallback },
      carried,
    )
    assert.deepEqual(JSON.parse(JSON.stringify(b)), b)
    for (const n of [b.ceiling, b.modelContext, b.modelRoom, b.player, b.reservedOut, b.nonHistory])
      assert.ok(n === null || ((Number.isSafeInteger(n) || Number.isInteger(n)) && n >= 0), String(n))
    if (b.player !== null) assert.ok(b.player > 0 && b.ceiling! <= b.player)
    if (b.modelRoom !== null) assert.ok(b.ceiling! <= b.modelRoom)
    assert.equal(b.ceiling === null, b.binds === "none")
  },
)

test("a reply that takes the whole context leaves the history no room: the window keeps nothing, honestly", () => {
  for (const maxOutputTokens of [8_000, 9_000]) {
    const b = windowBudget({ contextTokens: 8_000, maxOutputTokens }, { install: { ceiling: 64_000 } })
    assert.deepEqual([b.modelRoom, b.ceiling, b.binds], [0, 0, "model"])
    const w = resolveDeterministicWindow(projectModelTranscript(turns(3)), b)
    assert.deepEqual([w.entries.length, w.tokens], [0, 0])
  }
})

test("a caller's budget outside a tavern: its ceiling as the install's, no default of the app's", () => {
  assert.deepEqual(requestedBudget(undefined)(0), windowBudget())
  assert.deepEqual(requestedBudget({})(5), windowBudget({}, { install: { ceiling: null } }, 5))
  const m = { contextTokens: 32_000, maxOutputTokens: 4_000 }
  assert.deepEqual(
    requestedBudget({ ceiling: 20_000, model: m })(9_000),
    windowBudget(m, { install: { ceiling: 20_000 } }, 9_000),
  )
  for (const ceiling of [0, 1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.ok(Exit.isFailure(Schema.decodeUnknownExit(WindowRequest)({ ceiling })), String(ceiling))
})
