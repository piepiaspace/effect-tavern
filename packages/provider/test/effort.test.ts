// The five efforts: which one a call runs at, and what each is on a format's wire.
import assert from "node:assert/strict"
import { Schema } from "effect"
import { test } from "vite-plus/test"
import { effectiveOptions } from "../src/call.ts"
import { EFFORTS, EffortLevel, effortOptions, minEffort, resolveEffort, type Effort } from "../src/effort.ts"
import { fake } from "../src/fake.ts"

/** What every level is on one format's wire, in the order of `EFFORTS`. */
const wire = (format: Parameters<typeof effortOptions>[0], modelId?: string) =>
  EFFORTS.map((effort) => effortOptions(format, effort, modelId))
const thinking = (modelId?: string) =>
  wire("gemini", modelId).map((o) => o.google.thinkingConfig as Record<string, unknown>)

test("the levels run lowest first, and the schema takes those and no other", () => {
  assert.deepEqual(EFFORTS, ["off", "low", "medium", "high", "max"])
  const is = Schema.is(EffortLevel)
  assert.ok(EFFORTS.every((effort) => is(effort)))
  for (const other of ["minimal", "xhigh", "", null, undefined]) assert.ok(!is(other), String(other))
})

test("the minimum is off on native protocols, and steps down only an explicit effort on openai-compatible", () => {
  for (const format of ["anthropic", "gemini"] as const)
    for (const effort of [undefined, ...EFFORTS]) assert.equal(minEffort({ format, effort }), "off")
  const compat = (effort?: Effort) => minEffort({ format: "openai-compatible", effort })
  assert.deepEqual([undefined, ...EFFORTS].map(compat), [undefined, undefined, "low", "low", "low", "low"])
})

test("a call's own effort stands over the model's, and over the minimum", () => {
  const claude = { format: "anthropic", effort: "high" } as const
  const relay = { format: "openai-compatible" } as const
  assert.equal(resolveEffort(claude), "high")
  assert.equal(resolveEffort(claude, "off"), "off")
  assert.equal(resolveEffort(claude, undefined, true), "off")
  assert.equal(resolveEffort(claude, "max", true), "max")
  assert.equal(resolveEffort(relay), undefined)
  assert.equal(resolveEffort(relay, undefined, true), undefined)
  assert.equal(resolveEffort({ ...relay, effort: "max" }, undefined, true), "low")
})

test("openai-compatible sends the level by name, and nothing for off", () => {
  const [off, ...rest] = wire("openai-compatible")
  assert.deepEqual(off, {})
  assert.deepEqual(
    rest,
    ["low", "medium", "high", "max"].map((reasoningEffort) => ({ compat: { reasoningEffort } })),
  )
})

test("anthropic disables thinking for off, and thinks adaptively at any other level", () => {
  const [off, ...rest] = wire("anthropic")
  assert.deepEqual(off, { anthropic: { thinking: { type: "disabled" } } })
  assert.deepEqual(
    rest,
    ["low", "medium", "high", "max"].map((effort) => ({
      anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort },
    })),
  )
})

test("gemini 3 and later take a level: off is low with its thoughts hidden, max is high", () => {
  for (const id of ["gemini-3-flash-preview", "google/gemini-3.1-pro-preview", "gemini-4-neon"])
    assert.deepEqual(
      thinking(id),
      [
        { thinkingLevel: "low", includeThoughts: false },
        { thinkingLevel: "low", includeThoughts: true },
        { thinkingLevel: "medium", includeThoughts: true },
        { thinkingLevel: "high", includeThoughts: true },
        { thinkingLevel: "high", includeThoughts: true },
      ],
      id,
    )
})

test("gemini 2 takes a budget within its model's range", () => {
  const budgets = (id?: string) => thinking(id).map((t) => t.thinkingBudget)
  assert.deepEqual(budgets("gemini-2.5-pro"), [128, 2048, 8192, 24576, 32768])
  for (const id of ["gemini-2.5-flash", "models/gemini-2.0-flash"])
    assert.deepEqual(budgets(id), [0, 2048, 8192, 24576, 24576], id)
  assert.deepEqual(budgets(), [0, 2048, 8192, 24576, 32768]) // a model with no name to read
  assert.deepEqual(
    thinking("gemini-2.5-pro").map((t) => t.includeThoughts),
    [false, true, true, true, true],
  )
})

test("an option passed as undefined leaves the model's own", () => {
  const model = { ...fake(() => ({ text: "" })), effort: "high" as const, maxOutputTokens: 900 }
  const own = { effort: "high", maxOutputTokens: 900 }
  assert.deepEqual(effectiveOptions(model, {}), own)
  assert.deepEqual(effectiveOptions(model, { effort: undefined, maxOutputTokens: undefined }), own)
  assert.deepEqual(effectiveOptions(model, { name: "x", effort: "off", maxOutputTokens: 5 }), {
    name: "x",
    effort: "off",
    maxOutputTokens: 5,
  })
  const bare = effectiveOptions(
    { ...model, effort: undefined, maxOutputTokens: undefined },
    { effort: undefined, maxOutputTokens: undefined },
  )
  assert.deepEqual(Object.keys(bare), [])
})
