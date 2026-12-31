// The recent transcript's budget (budget.ts): the player's ceiling on the transcript as it is read, known or none, the
// one thing a window is cut to. Every count crosses JSON as itself; raising the ceiling brings back history at once.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Exit, Schema, SchemaGetter } from "effect"
import { test } from "vite-plus/test"
import {
  APP_DEFAULT_RECENT_TOKENS,
  availableInputTokens,
  boundStepInput,
  effectiveWindowStride,
  requestedBudget,
  STORY_WINDOW_STRIDE_TOKENS,
  WindowBudget,
  windowBudget,
  WindowRequest,
  WindowView,
} from "../src/budget.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"

test("no ceiling unless one is brought, and nothing made up", () => {
  assert.deepEqual(windowBudget(), { ceiling: null, from: "default", stride: STORY_WINDOW_STRIDE_TOKENS })
  // the app's default is the caller's to bring (128K with 32K story stride, decoupled from chat's 8K stride)
  const app = windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  assert.deepEqual([app.ceiling, app.from, app.stride], [128_000, "default", 32_768])
  // the install's setting stands over the default, a cleared one included
  assert.deepEqual(windowBudget({ install: { ceiling: null }, defaultCeiling: 128_000 }), {
    ceiling: null,
    from: "install",
    stride: STORY_WINDOW_STRIDE_TOKENS,
  })
  // small ceilings clamp stride to at most floor(ceiling / 2) so half-window marks still hold
  assert.deepEqual(windowBudget({ install: { ceiling: 20_000 }, defaultCeiling: 128_000 }), {
    ceiling: 20_000,
    from: "install",
    stride: 10_000,
  })
  assert.deepEqual(windowBudget({ install: { ceiling: 48_000 }, defaultCeiling: 128_000 }), {
    ceiling: 48_000,
    from: "install",
    stride: 24_000,
  })
  assert.equal(effectiveWindowStride(16_000, STORY_WINDOW_STRIDE_TOKENS), 8_000)
  assert.equal(effectiveWindowStride(1, STORY_WINDOW_STRIDE_TOKENS), 1)
  assert.equal(effectiveWindowStride(null, STORY_WINDOW_STRIDE_TOKENS), STORY_WINDOW_STRIDE_TOKENS)
})

test("availableInputTokens and boundStepInput respect declared contextWindow when tighter than default", () => {
  assert.equal(availableInputTokens(undefined), undefined)
  assert.equal(availableInputTokens({}), undefined)
  assert.equal(availableInputTokens({ contextWindow: 128_000 }), 128_000)
  assert.equal(availableInputTokens({ contextWindow: 128_000, maxOutputTokens: 8_192 }), 119_808)
  assert.equal(availableInputTokens({ contextWindow: 4_096, maxOutputTokens: 8_192 }), 1)
  assert.deepEqual(boundStepInput({ maxStepInputTokens: 262_144, maxSteps: 8 }, undefined), {
    maxStepInputTokens: 262_144,
    maxSteps: 8,
  })
  assert.deepEqual(
    boundStepInput({ maxStepInputTokens: 262_144, maxSteps: 8 }, { contextWindow: 128_000, maxOutputTokens: 8_192 }),
    { maxStepInputTokens: 119_808, maxSteps: 8 },
  )
  assert.deepEqual(
    boundStepInput({ maxStepInputTokens: 262_144, maxSteps: 8 }, { contextWindow: 1_000_000, maxOutputTokens: 16_384 }),
    { maxStepInputTokens: 262_144, maxSteps: 8 },
  )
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
  const kept = (b: WindowBudget) => resolveDeterministicWindow(entries, b)
  const [tight, roomy] = [10_000, 30_000].map((ceiling) => kept(windowBudget({ install: { ceiling } })))
  assert.ok(roomy.entries.length > tight.entries.length && roomy.tokens <= 30_000)
  assert.equal(kept(windowBudget({ install: { ceiling: null } })).entries.length, entries.length)
  // and back down again, to the same cut as before
  assert.deepEqual(kept(windowBudget({ install: { ceiling: 10_000 } })), tight)
})

const edges = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
const anyNumber = Schema.Union([Schema.Number, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))]).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((n: number) => (Number.isInteger(n) && n >= 0 && n <= 5 ? edges[n] : n)),
    encode: SchemaGetter.transform((n: number) => n),
  }),
)
it.prop(
  "whatever a caller hands in, a budget is one its Schema holds: a positive whole ceiling or none, never Infinity",
  { install: Schema.UndefinedOr(Schema.NullOr(anyNumber)), fallback: Schema.UndefinedOr(Schema.NullOr(anyNumber)) },
  ({ install, fallback }) => {
    const b = windowBudget({
      ...(install !== undefined && { install: { ceiling: install } }),
      defaultCeiling: fallback,
    })
    assert.deepEqual(JSON.parse(JSON.stringify(b)), b)
    assert.deepEqual(Schema.decodeUnknownSync(WindowBudget)(JSON.parse(JSON.stringify(b))), b)
  },
)

test("a window's Schema refuses what none is: Infinity, a fraction, a negative count, a zero bound", () => {
  const view = { budget: windowBudget({ install: { ceiling: 8_000 } }), cut: { tokens: 0, outside: 0 } }
  assert.ok(Exit.isSuccess(Schema.decodeUnknownExit(WindowView)(view)))
  for (const bad of [
    { ...view, cut: { ...view.cut, tokens: 1.5 } },
    { ...view, cut: { ...view.cut, outside: -1 } },
    { ...view, cut: { ...view.cut, tokens: Number.POSITIVE_INFINITY } },
    { ...view, budget: { ...view.budget, ceiling: 0 } },
    { ...view, budget: { ...view.budget, from: "model" } },
  ])
    assert.ok(Exit.isFailure(Schema.decodeUnknownExit(WindowView)(bad)), JSON.stringify(bad))
})

test("a caller's budget outside a tavern: its ceiling as the install's, no default of the app's", () => {
  assert.deepEqual(requestedBudget(undefined), windowBudget())
  assert.deepEqual(requestedBudget({}), windowBudget({ install: { ceiling: null } }))
  assert.deepEqual(requestedBudget({ ceiling: 20_000 }), windowBudget({ install: { ceiling: 20_000 } }))
  for (const ceiling of [0, 1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.ok(Exit.isFailure(Schema.decodeUnknownExit(WindowRequest)({ ceiling })), String(ceiling))
})
