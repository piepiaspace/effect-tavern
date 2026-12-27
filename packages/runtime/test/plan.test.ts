// The turn's plan (#348 FR-4 / DP-4): the knot merge, the resolver's layers and clamp, and the knot-pipeline lint.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Result, Schema } from "effect"
import { test } from "vite-plus/test"
import { lint } from "../src/lint.ts"
import {
  closedBy,
  DEFAULT_FROZEN_PLAN,
  FrozenPlan,
  mergeKnotPolicies,
  PIPELINE_STAGES,
  PipelinePolicy,
  resolvePlan,
  resolvePolicy,
  standingPlan,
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
  assert.deepEqual(plan.stages, DEFAULT_FROZEN_PLAN)
  assert.ok(PIPELINE_STAGES.every((s) => plan.from[s] === "default"))
})

test("positive declarations keep the host's selected execution shape", () => {
  const execution = { lookup: "direct", record: "direct", narrate: "agent" } as const
  const plain = planned({ execution })
  assert.deepEqual([plain.stages.lookup, plain.from.lookup], ["direct", "default"])
  const forced = planned({ execution, card: { lookup: true, record: true }, story: { narrate: true } })
  assert.deepEqual([forced.stages.lookup, forced.stages.record, forced.stages.narrate], ["direct", "direct", "agent"])
})

test("the declared policy retains modes before a turn establishes their prerequisites", () => {
  const policy = resolvePolicy({
    execution: { dream: "agent" },
    card: { record: false, dream: true },
    knot: { record: true, narrate: true },
    command: { narrate: true, theater: false },
    story: { narrate: false, offstage: false },
  })
  assert.deepEqual(policy.stages, {
    ...DEFAULT_FROZEN_PLAN,
    narrate: "off",
    record: "agent",
    theater: "off",
    offstage: false,
    dream: "agent",
  })
  assert.deepEqual(policy.from, {
    lookup: "default",
    narrate: "story",
    polish: "default",
    record: "knot",
    theater: "command",
    offstage: "story",
    dream: "card",
  })
})

test("the boss chapter narrates in the turn its knot becomes active, over a card that narrates nothing", () => {
  const card = { narrate: false } as const
  const exploring = planned({ card, knots: [{ id: "explore" }] })
  assert.deepEqual(
    [exploring.stages.narrate, exploring.stages.lookup, exploring.stages.polish, exploring.stages.record],
    ["off", "off", "off", "off"],
  )
  assert.deepEqual(
    [exploring.from.narrate, exploring.from.lookup, exploring.from.polish, exploring.from.record],
    ["card", "unasked", "unmet", "unmet"],
  )
  const boss = planned({ card, knots: [{ id: "explore" }, { id: "boss", pipeline: { narrate: true } }] })
  assert.deepEqual([boss.stages.narrate, boss.from.narrate, boss.stages.record], ["direct", "knot", "agent"])
})

test("knots active together that disagree on a stage are refused, naming the pair", () => {
  const knots = [
    { id: "b", pipeline: { narrate: true } },
    { id: "c", pipeline: { narrate: false, polish: false } },
    { id: "a", pipeline: { narrate: false } },
  ] as const
  assert.deepEqual(mergeKnotPolicies(knots), {
    policy: { polish: false },
    conflicts: [{ stage: "narrate", left: "a", right: "b" }],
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

test("record with no prose or facts: refused when the command asks for it, off when only defaults want it", () => {
  const silent = planned({ command: { narrate: false } })
  assert.deepEqual([silent.stages.record, silent.from.record], ["off", "unmet"])
  assert.deepEqual([silent.stages.theater, silent.from.theater], ["off", "unmet"])
  assert.match(
    refusal({ command: { narrate: false, record: true } }),
    /record requires established prose or explicit facts/,
  )
  const facts = planned({ command: { narrate: false, record: true }, supplied: { facts: true } })
  assert.deepEqual([facts.stages.record, facts.from.record, facts.stages.theater], ["agent", "command", "direct"])
  // facts give polish nothing to work on
  assert.deepEqual([facts.stages.polish, facts.from.polish], ["off", "unmet"])
  assert.match(refusal({ command: { narrate: false, polish: true }, supplied: { facts: true } }), /polish has no prose/)
  assert.match(refusal({ command: { narrate: true }, supplied: { prose: "caller" } }), /narrate has nothing to write/)
})

test("supplied prose is recorded, and polished when anyone asks: the default leaves a caller's words as given", () => {
  const supplied = planned({ supplied: { prose: "caller" } })
  assert.deepEqual(
    [supplied.stages.narrate, supplied.from.narrate, supplied.stages.record, supplied.stages.theater],
    ["off", "unmet", "agent", "direct"],
  )
  assert.deepEqual([supplied.stages.polish, supplied.from.polish], ["off", "unasked"])
  for (const asked of [
    { command: { polish: true } },
    { card: { polish: true } },
    { story: { polish: true } },
  ] as const) {
    const polished = planned({ ...asked, supplied: { prose: "caller" } })
    assert.equal(polished.stages.polish, "direct", JSON.stringify(asked))
  }
})

test("lookup asked for on its own is honoured; from defaults alone it runs only for narration", () => {
  const recall = planned({ command: { narrate: false, lookup: true } })
  assert.deepEqual([recall.stages.lookup, recall.from.lookup, recall.stages.narrate], ["agent", "command", "off"])
  const quiet = planned({ knots: [{ id: "explore", pipeline: { narrate: false } }] })
  assert.deepEqual([quiet.stages.lookup, quiet.from.lookup], ["off", "unasked"])
  const declared = planned({ card: { narrate: false, lookup: true } })
  assert.deepEqual([declared.stages.lookup, declared.from.lookup], ["agent", "card"])
})

test("dream is a stage of its own, on by default and closed with offstage", () => {
  assert.deepEqual([planned({}).stages.dream, planned({ card: { dream: false } }).stages.dream], ["direct", "off"])
  const closed = planned({ story: { offstage: false } })
  assert.deepEqual([closed.stages.dream, closed.from.dream, closed.from.offstage], ["off", "unmet", "story"])
  assert.deepEqual(planned({ card: { offstage: false }, story: { dream: true } }).stages.dream, "off")
  assert.match(refusal({ command: { dream: true, offstage: false } }), /dream is an offstage model call/)
  assert.match(refusal({ card: { offstage: false }, command: { dream: true } }), /offstage is closed/)
})

test("the story's policy clamps from outside: false beats any command, true needs what the stage works on", () => {
  const clamped = planned({ command: { polish: true, record: true }, story: { polish: false, record: false } })
  assert.deepEqual([clamped.stages.polish, clamped.from.polish, clamped.stages.record], ["off", "story", "off"])
  // closing record leaves theater as it is
  assert.deepEqual([clamped.stages.theater, clamped.from.theater], ["direct", "default"])
  const forced = planned({ card: { polish: false }, story: { polish: true } })
  assert.deepEqual([forced.stages.polish, forced.from.polish], ["direct", "story"])
  const ungrounded = planned({ card: { narrate: false }, story: { record: true } })
  assert.deepEqual([ungrounded.stages.record, ungrounded.from.record], ["off", "unmet"])
  // the player's closed offstage clamps a command's dream without refusing it
  const quiet = planned({ command: { dream: true }, story: { dream: false } })
  assert.deepEqual([quiet.stages.dream, quiet.from.dream], ["off", "story"])
})

test("the story's closing pass never refuses: an ask the story's false leaves without ground is closed, not refused", () => {
  // narrate closed by the story: a command's polish has no prose to work on, and the turn goes on without it
  const quiet = planned({ command: { polish: true }, story: { narrate: false } })
  assert.deepEqual([quiet.stages.narrate, quiet.from.narrate], ["off", "story"])
  assert.deepEqual([quiet.stages.polish, quiet.from.polish], ["off", "unmet"])
  // a view's advance asks record with facts: the story's closed narrate leaves the facts' scene standing
  const facts = planned({ command: { record: true }, story: { narrate: false }, supplied: { facts: true } })
  assert.deepEqual([facts.stages.record, facts.from.record], ["agent", "command"])
  // without facts, record stood on narration: closed with it
  const bare = planned({ command: { record: true, theater: true }, story: { narrate: false } })
  assert.deepEqual([bare.stages.record, bare.stages.theater, bare.from.record], ["off", "off", "unmet"])
  // the player's closed offstage takes a command's dream with it
  const sleep = planned({ command: { dream: true }, story: { offstage: false } })
  assert.deepEqual([sleep.stages.dream, sleep.from.dream, sleep.from.offstage], ["off", "unmet", "story"])
  // what the command asks on its own ground is still refused
  assert.match(refusal({ command: { narrate: false, record: true }, story: { polish: false } }), /record requires/)
})

test("a frozen plan under the story's closing pass loses what the story closed and what stood on it", () => {
  const from = Object.fromEntries(Object.keys(DEFAULT_FROZEN_PLAN).map((s) => [s, "command"])) as ExecutionPlan["from"]
  const frozen = { stages: DEFAULT_FROZEN_PLAN, from }
  assert.deepEqual(closedBy(frozen, { offstage: false }).stages, {
    ...DEFAULT_FROZEN_PLAN,
    offstage: false,
    dream: "off",
  })
  assert.deepEqual(closedBy(frozen, { polish: false, dream: true }).stages, {
    ...DEFAULT_FROZEN_PLAN,
    polish: "off",
  })
  assert.deepEqual(closedBy(frozen, undefined), frozen)
})

test("the player's own prose is never polished, though the story forces polish on and the command asks", () => {
  const edited = planned({ card: { polish: true }, story: { polish: true }, supplied: { prose: "player" } })
  assert.deepEqual([edited.stages.polish, edited.from.polish, edited.stages.record], ["off", "unmet", "agent"])
  assert.match(
    refusal({ command: { polish: true }, supplied: { prose: "player" } }),
    /polish never rewrites the player's own prose/,
  )
})

test("policies accept only booleans while frozen history retains execution modes", () => {
  const decode = Schema.decodeUnknownSync(PipelinePolicy, { onExcessProperty: "error" })
  const card = decode({ narrate: true, lookup: false, offstage: true })
  assert.deepEqual(card, { narrate: true, lookup: false, offstage: true })
  for (const mode of ["agent", "direct", "off"]) assert.throws(() => decode({ narrate: mode }))
  assert.throws(() => decode({ externalMcp: [] }))
  const plan = planned({ card, command: { narrate: false }, story: { narrate: true, lookup: true } })
  assert.deepEqual([plan.stages.narrate, plan.from.narrate, plan.stages.lookup], ["direct", "story", "agent"])
  const historical = { ...DEFAULT_FROZEN_PLAN, narrate: "agent", record: "direct", lookup: "direct" }
  const stages = Schema.decodeUnknownSync(FrozenPlan)(historical)
  assert.deepEqual(closedBy({ stages, from: plan.from }, { narrate: true }).stages, historical)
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
  supplied: Arbitrary.all({
    prose: Arbitrary.schema(Schema.UndefinedOr(Schema.Literals(["caller", "player"]))),
    facts: Arbitrary.schema(Schema.Boolean),
  }),
}

it.prop(
  "the story's false is absolute: whatever the layers below say, a plan never runs that stage",
  inputs,
  (input) => {
    const r = resolvePlan(input)
    if (Result.isFailure(r)) return
    for (const s of PIPELINE_STAGES)
      if (input.story[s] === false)
        assert.deepEqual([r.success.stages[s], r.success.from[s]], [s === "offstage" ? false : "off", "story"])
  },
)

it.prop("the story opens work exactly where the stage has its ground", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isFailure(r)) return
  const { stages, from } = r.success
  for (const s of PIPELINE_STAGES)
    if (input.story[s])
      assert.equal(
        stages[s],
        from[s] === "story" ? DEFAULT_FROZEN_PLAN[s] : "off",
        `${s}: on ${stages[s]} from ${from[s]}`,
      )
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

it.prop(
  "a command's explicit request is honoured or refused, never dropped, unless the story's false closes it or its ground",
  inputs,
  (input) => {
    const r = resolvePlan(input)
    if (Result.isFailure(r)) return
    const closes = PIPELINE_STAGES.some((s) => input.story[s] === false)
    for (const s of PIPELINE_STAGES)
      if (input.command[s] && !closes) assert.equal(r.success.stages[s], DEFAULT_FROZEN_PLAN[s], s)
  },
)

const opening = (story: PlanInput["story"]) =>
  story && Object.fromEntries(Object.entries(story).filter(([, v]) => v !== false))

it.prop(
  "the story's false only closes: it refuses nothing, and opens nothing its positive switches alone leave closed",
  inputs,
  (input) => {
    const [under, open] = [resolvePlan(input), resolvePlan({ ...input, story: opening(input.story) })]
    if (Result.isFailure(open)) return
    assert.ok(Result.isSuccess(under), Result.isFailure(under) ? under.failure.message : "")
    for (const s of PIPELINE_STAGES)
      if (under.success.stages[s] && under.success.stages[s] !== "off")
        assert.equal(under.success.stages[s], open.success.stages[s], s)
  },
)

it.prop("a closed offstage closes dream, whoever asked for it", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isSuccess(r) && !r.success.stages.offstage) assert.equal(r.success.stages.dream, "off")
})

it.prop("a plan is total: every stage has a value and a source, and nothing else", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isFailure(r)) return
  assert.deepEqual(Object.keys(r.success.stages).sort(), [...PIPELINE_STAGES].sort())
  assert.deepEqual(Object.keys(r.success.from).sort(), [...PIPELINE_STAGES].sort())
  assert.ok(Schema.is(FrozenPlan)(r.success.stages))
})

it.prop("a refusal comes only from conflicting knots or a command asking what the turn cannot do", inputs, (input) => {
  const r = resolvePlan(input)
  if (Result.isSuccess(r)) return
  const conflicted = mergeKnotPolicies(input.knots).conflicts.length > 0
  const asked = PIPELINE_STAGES.some((s) => input.command[s] && input.story[s] !== false)
  assert.ok(conflicted || asked, r.failure.message)
})

it.prop(
  "the standing plan is the plan a line with no command and nothing supplied freezes, or the knots that refuse it",
  inputs,
  ({ knots, card, story }) => {
    const standing = standingPlan({ knots, card, story })
    const r = resolvePlan({ knots, card, story })
    if (Result.isSuccess(r)) return assert.deepEqual(standing, r.success)
    assert.ok("conflict" in standing)
    assert.deepEqual(standing.conflict, mergeKnotPolicies(knots).conflicts[0])
  },
)

// ───────── lint ─────────

const knot = (id: string, kind: "start" | "beat" | "end", extra: object = {}) => ({
  id,
  kind,
  title: id,
  brief: `${id} brief`,
  ...extra,
})

test("lint reports knots the graph or a first turn makes active together whose pipelines contradict, and only those", () => {
  const book = decodeStorybook({
    knots: [
      knot("hall", "start", { pipeline: { narrate: false }, diverts: [{ to: "end", cue: "leaves" }] }),
      knot("yard", "start", { pipeline: { narrate: true }, diverts: [{ to: "end", cue: "leaves" }] }),
      // a start a start field routes (bond): not certainly active at the opening, so the graph leaves it; a first turn
      // on bond 0 (greetings[0]) finds it beside hall, one on bond 4 (greetings[1]) has moved it on to fork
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
      ["error", "storybook.knots.gate.pipeline.narrate"],
    ],
  )
  assert.match(found[0].message, /hall and yard disagree on narrate, and both are active when the story opens/)
  assert.match(found[1].message, /on entering fork/)
  assert.match(
    found[2].message,
    /gate and hall disagree on narrate, and both are active on the first turn from greetings\[0\]/,
  )
  const routed = { ...card, greetings: [chat.greetings[1]] }
  assert.equal(lint(routed).filter((d) => d.rule === "knot-pipeline-conflict").length, 2, "on bond 4 gate has moved on")
})
