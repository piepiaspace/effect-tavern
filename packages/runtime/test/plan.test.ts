// The turn's plan (#348 FR-4 / DP-4): the knot merge, the resolver's layers and clamp, and the knot-pipeline lint.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Result, Schema } from "effect"
import { test } from "vite-plus/test"
import { lint } from "../src/lint.ts"
import {
  DEFAULT_RP_POLICY,
  mergeKnotPolicies,
  PIPELINE_STAGES,
  PipelinePolicy,
  resolvePlan,
  type ExecutionPlan,
  type PlanInput,
} from "../src/plan.ts"
import { decodeStorybook } from "../src/storybook.ts"
import { chat } from "./cards/index.ts"

const planned = (input: PlanInput): ExecutionPlan => {
  const r = resolvePlan(input)
  assert.ok(Result.isSuccess(r), Result.isFailure(r) ? r.failure.message : "")
  return r.success
}
const refusal = (input: PlanInput): string => {
  const r = resolvePlan(input)
  assert.ok(Result.isFailure(r), "expected a refusal")
  return r.failure.message
}

test("a card with no pipeline plans the default RP turn", () => {
  const plan = planned({})
  assert.deepEqual(plan.stages, DEFAULT_RP_POLICY)
  assert.ok(PIPELINE_STAGES.every((s) => plan.from[s] === "default"))
})

test("the boss chapter narrates in the turn its knot becomes active, over a card that narrates nothing", () => {
  const card = { narrate: false }
  const exploring = planned({ card, knots: [{ id: "explore" }] })
  assert.deepEqual(
    [exploring.stages.narrate, exploring.stages.lookup, exploring.stages.polish, exploring.stages.record],
    [false, false, false, false],
  )
  assert.deepEqual([exploring.from.narrate, exploring.from.lookup, exploring.from.record], ["card", "scene", "scene"])
  const boss = planned({ card, knots: [{ id: "explore" }, { id: "boss", pipeline: { narrate: true } }] })
  assert.deepEqual([boss.stages.narrate, boss.from.narrate, boss.stages.record], [true, "knot", true])
})

test("knots active together that disagree on a stage are refused, naming the pair", () => {
  const knots = [
    { id: "b", pipeline: { narrate: true } },
    { id: "c", pipeline: { narrate: false, polish: false } },
    { id: "a", pipeline: { narrate: false } },
  ]
  assert.deepEqual(mergeKnotPolicies(knots), {
    policy: { polish: false },
    conflicts: [{ stage: "narrate", off: "a", on: "b" }],
  })
  assert.match(refusal({ knots }), /knots a and b .* narrate/)
  // the same value, or a stage only one declares, is no conflict
  assert.deepEqual(
    mergeKnotPolicies([
      { id: "a", pipeline: { record: false } },
      { id: "b", pipeline: { record: false, theater: true } },
    ]),
    { policy: { record: false, theater: true }, conflicts: [] },
  )
})

test("record with no prose or facts: refused when the command asks for it, skipped when only defaults want it", () => {
  const silent = planned({ command: { narrate: false } })
  assert.deepEqual([silent.stages.record, silent.from.record], [false, "scene"])
  assert.match(
    refusal({ command: { narrate: false, record: true } }),
    /record requires established prose or explicit facts/,
  )
  const facts = planned({ command: { narrate: false, record: true }, supplied: { facts: true } })
  assert.deepEqual([facts.stages.record, facts.from.record], [true, "command"])
  const supplied = planned({ supplied: { prose: true } })
  assert.deepEqual(
    [supplied.stages.narrate, supplied.from.narrate, supplied.stages.polish, supplied.stages.record],
    [false, "scene", false, true],
  )
  assert.match(refusal({ command: { narrate: true }, supplied: { prose: true } }), /narrate has nothing to write/)
})

test("the story's policy clamps from outside: false beats any command, true needs the stage's ground", () => {
  const clamped = planned({ command: { polish: true, record: true }, story: { polish: false, record: false } })
  assert.deepEqual([clamped.stages.polish, clamped.from.polish, clamped.stages.record], [false, "story", false])
  // closing record leaves theater as it is
  assert.deepEqual([clamped.stages.theater, clamped.from.theater], [true, "default"])
  const forced = planned({ card: { polish: false }, story: { polish: true } })
  assert.deepEqual([forced.stages.polish, forced.from.polish], [true, "story"])
  const ungrounded = planned({ card: { narrate: false }, story: { record: true } })
  assert.deepEqual([ungrounded.stages.record, ungrounded.from.record], [false, "scene"])
})

// ───────── properties ─────────

const policy = Arbitrary.schema(PipelinePolicy)
const knotIds = ["a", "b", "c", "d", "e"]
const knots = Arbitrary.array(Arbitrary.all({ id: Arbitrary.schema(Schema.Literals(knotIds)), pipeline: policy }), {
  maxLength: 5,
})
const inputs = {
  command: policy,
  knots,
  card: policy,
  story: policy,
  supplied: Arbitrary.all({ prose: Arbitrary.schema(Schema.Boolean), facts: Arbitrary.schema(Schema.Boolean) }),
}

it.prop(
  "the story's false is absolute: whatever the layers below say, a plan never runs that stage",
  inputs,
  (input) => {
    const r = resolvePlan(input)
    if (Result.isFailure(r)) return
    for (const s of PIPELINE_STAGES)
      if (input.story[s] === false) assert.deepEqual([r.success.stages[s], r.success.from[s]], [false, "story"])
  },
)

it.prop("the story's true turns a stage on exactly where its ground holds", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isFailure(r)) return
  const { stages, from } = r.success
  for (const s of PIPELINE_STAGES)
    if (input.story[s] === true) assert.equal(stages[s], from[s] === "story", `${s}: on ${stages[s]} from ${from[s]}`)
})

it.prop(
  "the knot merge, and so the plan, is the same in any order of the active knots",
  {
    input: Arbitrary.all(inputs),
    order: Arbitrary.array(Arbitrary.schema(Schema.Int), { minLength: 5, maxLength: 5 }),
  },
  ({ input, order }) => {
    const shuffled = input.knots
      .map((k, i) => [order[i], k] as const)
      .sort(([a], [b]) => a - b)
      .map(([, k]) => k)
    const reordered = { ...input, knots: shuffled }
    assert.deepEqual(mergeKnotPolicies(shuffled), mergeKnotPolicies(input.knots))
    const [a, b] = [resolvePlan(input), resolvePlan(reordered)]
    assert.deepEqual(
      Result.isSuccess(a) ? a.success : a.failure.message,
      Result.isSuccess(b) ? b.success : b.failure.message,
    )
  },
)

it.prop("a plan is total: every stage has a value and a source, and nothing else", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isFailure(r)) return
  assert.deepEqual(Object.keys(r.success.stages).sort(), [...PIPELINE_STAGES].sort())
  assert.deepEqual(Object.keys(r.success.from).sort(), [...PIPELINE_STAGES].sort())
  for (const s of PIPELINE_STAGES) assert.equal(typeof r.success.stages[s], "boolean")
})

it.prop("a refusal comes only from conflicting knots or a command asking what the turn cannot do", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isSuccess(r)) return
  const conflicted = mergeKnotPolicies(input.knots).conflicts.length > 0
  const asked = PIPELINE_STAGES.some((s) => input.command[s] === true && input.story[s] !== false)
  assert.ok(conflicted || asked, r.failure.message)
})

// ───────── lint ─────────

const knot = (id: string, kind: "start" | "beat" | "end", extra: object = {}) => ({
  id,
  kind,
  title: id,
  brief: `${id} brief`,
  ...extra,
})

test("lint reports knots the graph alone makes active together whose pipelines contradict, and only those", () => {
  const book = decodeStorybook({
    knots: [
      knot("hall", "start", { pipeline: { narrate: false }, diverts: [{ to: "end", cue: "leaves" }] }),
      knot("yard", "start", { pipeline: { narrate: true }, diverts: [{ to: "end", cue: "leaves" }] }),
      // a start that may move on by a pure divert before any turn: not certainly active at the opening
      knot("gate", "start", {
        pipeline: { narrate: true },
        diverts: [{ to: "fork", when: { path: "/bond", op: "gte", value: 3 } }],
      }),
      // unconditional pure diverts: left and right enter together
      knot("fork", "beat", { diverts: [{ to: "left" }, { to: "right" }] }),
      knot("left", "beat", { pipeline: { record: false }, diverts: [{ to: "end", cue: "done" }] }),
      knot("right", "beat", { pipeline: { record: true }, diverts: [{ to: "end", cue: "done" }] }),
      // a conditioned divert: left to the runtime check
      knot("maybe", "beat", { pipeline: { record: true }, diverts: [{ to: "end", cue: "done" }] }),
      knot("end", "end"),
    ],
  })
  const card = {
    ...chat,
    storybook: {
      knots: book.knots.map((k) =>
        k.id === "hall" ? { ...k, diverts: [...(k.diverts ?? []), { to: "maybe", cue: "maybe" }] } : k,
      ),
    },
  }
  const found = lint(card).filter((d) => d.rule === "knot-pipeline-conflict")
  assert.deepEqual(
    found.map((d) => [d.level, d.path]),
    [
      ["error", "storybook.knots.hall.pipeline.narrate"],
      ["error", "storybook.knots.left.pipeline.record"],
    ],
  )
  assert.match(
    found[0].message,
    /hall turns narrate off and yard turns it on, and both are active when the story opens/,
  )
  assert.match(found[1].message, /on entering fork/)
})
