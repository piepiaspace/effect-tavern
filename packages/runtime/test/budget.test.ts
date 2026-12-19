// The recent transcript's budget (budget.ts): two bounds, each known or none, never standing in for each other. The
// player's ceiling on the transcript as it is read; the narrate model's context and output cap, which the whole request
// is held to (capabilities/narrate-request.ts). Every count crosses JSON as itself; raising either brings back history.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Exit, Schema, SchemaGetter } from "effect"
import { test } from "vite-plus/test"
import {
  APP_DEFAULT_RECENT_TOKENS,
  requestedSource,
  WINDOW_STRIDE_TOKENS,
  WindowBudget,
  windowBudget,
  WindowRequest,
  WindowView,
} from "../src/budget.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"

test("nothing declared and no ceiling: no bound at all, and nothing made up", () => {
  assert.deepEqual(windowBudget(), {
    player: null,
    from: "default",
    model: { context: null, output: null },
    stride: WINDOW_STRIDE_TOKENS,
  })
  // the app's default is the caller's to bring
  const app = windowBudget({}, { defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  assert.deepEqual([app.player, app.from], [64_000, "default"])
  // the install's setting stands over the default, a cleared one included
  assert.equal(windowBudget({}, { install: { ceiling: null }, defaultCeiling: 64_000 }).player, null)
  assert.deepEqual(windowBudget({}, { install: { ceiling: 20_000 }, defaultCeiling: 64_000 }).player, 20_000)
  // the model's side is what it declares, each alone: no reply room made up, no 20%
  assert.deepEqual(windowBudget({ contextTokens: 128_000 }).model, { context: 128_000, output: null })
  assert.deepEqual(windowBudget({ contextTokens: 200_000, maxOutputTokens: 64_000 }).model, {
    context: 200_000,
    output: 64_000,
  })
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

test("the player's ceiling cuts the transcript as it is read; raised, it brings back what fits at once", () => {
  const entries = projectModelTranscript(turns(60))
  const kept = (b: WindowBudget) => resolveDeterministicWindow(entries, { ceiling: b.player, stride: b.stride })
  const [tight, roomy] = [10_000, 30_000].map((ceiling) => kept(windowBudget({}, { install: { ceiling } })))
  assert.ok(roomy.entries.length > tight.entries.length && roomy.tokens <= 30_000)
  assert.equal(kept(windowBudget({}, { install: { ceiling: null } })).entries.length, entries.length)
  // and back down again, to the same cut as before
  assert.deepEqual(kept(windowBudget({}, { install: { ceiling: 10_000 } })), tight)
})

const edges = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
const anyNumber = Schema.Union([Schema.Number, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))]).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((n: number) => (Number.isInteger(n) && n >= 0 && n <= 5 ? edges[n] : n)),
    encode: SchemaGetter.transform((n: number) => n),
  }),
)
it.prop(
  "whatever a caller hands in, a budget is one its Schema holds: positive whole counts or none, never Infinity",
  {
    context: Schema.UndefinedOr(anyNumber),
    output: Schema.UndefinedOr(anyNumber),
    install: Schema.UndefinedOr(Schema.NullOr(anyNumber)),
    fallback: Schema.UndefinedOr(Schema.NullOr(anyNumber)),
  },
  ({ context, output, install, fallback }) => {
    const b = windowBudget(
      { contextTokens: context, maxOutputTokens: output },
      { ...(install !== undefined && { install: { ceiling: install } }), defaultCeiling: fallback },
    )
    assert.deepEqual(JSON.parse(JSON.stringify(b)), b)
    assert.deepEqual(Schema.decodeUnknownSync(WindowBudget)(JSON.parse(JSON.stringify(b))), b)
  },
)

test("a reading's Schema refuses what no reading is: Infinity, a fraction, a negative room, an unknown bound", () => {
  const view = {
    budget: windowBudget({ contextTokens: 8_000 }),
    cut: { tokens: 0, outside: 0, binds: "none" },
    fit: { room: 8_000, over: 0 },
    reading: "baseline",
  }
  assert.ok(Exit.isSuccess(Schema.decodeUnknownExit(WindowView)(view)))
  for (const bad of [
    { ...view, fit: { room: Number.POSITIVE_INFINITY, over: 0 } },
    { ...view, fit: { room: -1, over: 0 } },
    { ...view, cut: { ...view.cut, tokens: 1.5 } },
    { ...view, cut: { ...view.cut, binds: "both" } },
    { ...view, budget: { ...view.budget, player: 0 } },
  ])
    assert.ok(Exit.isFailure(Schema.decodeUnknownExit(WindowView)(bad)), JSON.stringify(bad))
})

test("a caller's budget outside a tavern: its ceiling as the install's, no default of the app's, no hat", () => {
  assert.deepEqual(requestedSource(undefined), { budget: windowBudget() })
  assert.deepEqual(requestedSource({}), { budget: windowBudget({}, { install: { ceiling: null } }) })
  const m = { contextTokens: 32_000, maxOutputTokens: 4_000 }
  assert.deepEqual(requestedSource({ ceiling: 20_000, model: m }), {
    budget: windowBudget(m, { install: { ceiling: 20_000 } }),
  })
  for (const ceiling of [0, 1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.ok(Exit.isFailure(Schema.decodeUnknownExit(WindowRequest)({ ceiling })), String(ceiling))
})
