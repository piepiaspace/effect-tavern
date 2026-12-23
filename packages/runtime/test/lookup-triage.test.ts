import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { contextLookup, freeze, type Resource, type Unit } from "../src/context.ts"
import { ResourceId } from "../src/ids.ts"
import { HI, LO } from "../src/decision-thresholds.ts"
import { CODE_MODE_PROMPTS } from "../src/context-engine/prompts.ts"
import {
  buildLookupQuestions,
  evaluateLookupPlan,
  CUSTOM_JUDGE_ASK,
  DEFAULT_RELEVANCE_ASK,
  DECISION_MAX_CHARS,
  DECISION_MAX_QUESTIONS,
  type BuildLookupQuestionsInput,
  type LookupQuestionBatch,
  type DeliveryPlanner,
} from "../src/lookup-triage.ts"

const unit = (id: string, patch: Partial<Unit> = {}): Unit => ({ resourceId: id, title: id, ...patch })
const batch = (units: readonly Unit[], patch: Partial<BuildLookupQuestionsInput> = {}): LookupQuestionBatch => {
  const built = buildLookupQuestions({ scene: "", input: { text: "Continue." }, hasInput: true, units, ...patch })
  assert.ok(!("skipped" in built))
  return built
}
const answers = (built: LookupQuestionBatch, values: readonly unknown[]) =>
  Object.fromEntries(Object.keys(built.questions).map((key, i) => [key, { probability: values[i] }]))
const planner: DeliveryPlanner = (refs) => {
  const ids = new Set<string>()
  for (const id of refs) {
    if (id.includes("#")) ids.add(id.split("#")[0])
    ids.add(id)
  }
  return ids.size > 8
    ? { ok: false, code: "too_many_refs", message: "At most eight resources." }
    : { ok: true, value: [...ids].map((resourceId) => ({ resourceId })) }
}
const selection = (plan: ReturnType<typeof evaluateLookupPlan>) =>
  plan.kind === "settled" ? plan.selection : plan.fallback
const sectioned = (judge?: string): Unit =>
  unit("parent", {
    title: "Imperial Archive",
    summary: "Provincial tax records.",
    ...(judge && { judge }),
    sections: [{ resourceId: "parent#north", title: "Northern exemptions" }],
  })

test("lookup questions keep the subject when a judge replaces default relevance", () => {
  const built = batch([sectioned("Does the current exchange rely on a tax record?")], {
    scene: "Shuen arrived with a tall attendant.",
    input: { text: "Ask her about the northern taxes.", note: "Use the archive." },
  })
  assert.equal(built.needsScene, true)
  assert.match(built.state, /<scene>[\s\S]*Shuen arrived/)
  assert.match(built.state, /<input>[\s\S]*Ask her about the northern taxes/)
  assert.match(built.state, /Player note: Use the archive/)
  assert.equal(built.asked.length, 2)
  const parent = built.questions.u0.instructions
  assert.ok(parent.startsWith(CUSTOM_JUDGE_ASK))
  assert.ok(!parent.includes(DEFAULT_RELEVANCE_ASK))
  assert.match(parent, /Imperial Archive/)
  assert.match(parent, /Provincial tax records/)
  assert.match(parent, /Does the current exchange rely on a tax record/)
  assert.equal(built.asked[1].kind, "section")
  assert.ok(built.questions.u1.instructions.startsWith(DEFAULT_RELEVANCE_ASK))
  assert.match(
    built.questions.u1.instructions,
    /Imperial Archive[\s\S]*Provincial tax records[\s\S]*Northern exemptions/,
  )
})

test("plain entries receive the recent scene and use summary before a fallback excerpt", () => {
  const built = batch([unit("entry", { summary: "Subject summary.", excerpt: "Fallback excerpt." })], {
    scene: "The attendant waits.",
  })
  assert.equal(built.needsScene, true)
  assert.match(built.state, /The attendant waits/)
  assert.match(built.questions.u0.instructions, /Subject summary/)
  assert.ok(!built.questions.u0.instructions.includes("Fallback excerpt"))
  const bare = batch([unit("internal_07", { excerpt: "The northern tax code." })])
  assert.match(bare.questions.u0.instructions, /internal_07[\s\S]*摘录：The northern tax code/)
})

test("empty scenes are omitted and inputless judges or notes still receive an available scene", () => {
  assert.equal(batch([unit("entry")]).needsScene, false)
  for (const patch of [
    { units: [unit("entry", { judge: "Is the gate relevant?" })] },
    { notes: [{ key: "gate/history", summary: "Earlier gate incident." }] },
  ]) {
    const built = batch([], { scene: "The gate opened.", input: {}, hasInput: false, ...patch })
    assert.equal(built.needsScene, true)
    assert.match(built.state, /The gate opened/)
  }
})

test("resident entries ask only unread sections and preserve parent metadata", () => {
  const built = batch([{ ...sectioned("Is the archive relevant?"), resident: true }])
  assert.equal(built.asked.length, 1)
  const item = built.asked[0]
  assert.equal(item.kind, "section")
  assert.ok(item.kind === "section")
  assert.equal(item.parentResident, true)
  assert.equal(item.parentHasJudge, true)
  assert.equal(item.parentId, "parent")
})

test("decision question budget counts parents, sections and notes independently of catalog completeness", () => {
  const units = Array.from({ length: 100 }, (_, i) =>
    unit(`r${i}`, {
      sections: [{ resourceId: `r${i}#s`, title: "S" }],
    }),
  )
  assert.equal(Object.keys(batch(units).questions).length, DECISION_MAX_QUESTIONS)
  assert.deepEqual(
    buildLookupQuestions({
      scene: "",
      input: {},
      hasInput: true,
      units,
      notes: [{ key: "overflow", summary: "One additional question." }],
    }),
    { skipped: "decision-budget-exceeded" },
  )
  const onlyEntries = Array.from({ length: DECISION_MAX_QUESTIONS + 1 }, (_, i) => unit(`r${i}`))
  assert.deepEqual(buildLookupQuestions({ scene: "", input: {}, hasInput: true, units: onlyEntries }), {
    skipped: "decision-budget-exceeded",
  })
})

test("decision character budget includes complete serialized questions and state", () => {
  for (const patch of [
    { scene: "x".repeat(DECISION_MAX_CHARS) },
    { input: { text: "x".repeat(DECISION_MAX_CHARS) } },
    { units: [unit("entry", { summary: "x".repeat(DECISION_MAX_CHARS) })] },
  ]) {
    assert.deepEqual(buildLookupQuestions({ scene: "", input: {}, hasInput: true, units: [unit("entry")], ...patch }), {
      skipped: "decision-budget-exceeded",
    })
  }
  const built = batch(Array.from({ length: 70 }, (_, i) => unit(`entry${i}`, { summary: "x".repeat(150) })))
  assert.ok(built.asked.reduce((n, item) => n + item.label.length, 0) > 10_000)
  assert.ok(JSON.stringify({ state: built.state, questions: built.questions }).length <= DECISION_MAX_CHARS)
})

test("high-confidence selections settle with bands and delivery marks", () => {
  const built = batch([unit("hit"), unit("miss")], { notes: [{ key: "note", summary: "Past." }] })
  const plan = evaluateLookupPlan(answers(built, [0.95, 0.05, 0.9]), built, planner)
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, ["hit"])
  assert.deepEqual(selection(plan).noteKeys, ["note"])
  assert.deepEqual(
    plan.lines.map((line) => line.band),
    [
      [LO, HI],
      [LO, HI],
      [LO, HI],
    ],
  )
  assert.deepEqual(
    plan.lines.map((line) => line.read),
    [true, undefined, true],
  )
})

test("uncertain, missing and invalid probabilities escalate with only confident fallback items", () => {
  for (const value of [LO, HI, 0.5, undefined, null, "0.9", NaN, Infinity, -0.1, 1.1]) {
    const built = batch([unit("sure"), unit("uncertain")])
    const plan = evaluateLookupPlan(answers(built, [0.95, value]), built, planner)
    assert.equal(plan.kind, "escalate")
    assert.ok(plan.kind === "escalate")
    assert.equal(plan.reason, "uncertain")
    assert.deepEqual(plan.fallback.deliverIds, ["sure"])
    assert.ok(plan.lines.every((line) => line.read === undefined))
  }
})

test("a child hit carries its unheld parent when the parent has no judge", () => {
  const built = batch([sectioned()])
  const plan = evaluateLookupPlan(answers(built, [0.05, 0.95]), built, planner)
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, ["parent", "parent#north"])
  assert.ok(plan.lines.every((line) => line.read))
})

test("an unheld parent's judge gates child hits with hit, miss and uncertain states", () => {
  for (const [parent, kind, ids, reason] of [
    [0.95, "settled", ["parent", "parent#north"], undefined],
    [0.05, "settled", [], undefined],
    [0.5, "escalate", [], "parent-judge-conflict"],
  ] as const) {
    const built = batch([sectioned("Is the archive relevant?")])
    const plan = evaluateLookupPlan(answers(built, [parent, 0.9]), built, planner)
    assert.equal(plan.kind, kind)
    assert.deepEqual(selection(plan).deliverIds, ids)
    if (plan.kind === "escalate") assert.equal(plan.reason, reason)
  }
})

test("a resident parent's judge does not gate its independently relevant section", () => {
  const built = batch([{ ...sectioned("Is the archive relevant?"), resident: true }])
  const plan = evaluateLookupPlan(answers(built, [0.95]), built, (refs) => ({
    ok: true,
    value: refs.map((resourceId) => ({ resourceId })),
  }))
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, ["parent#north"])
})

test("packing charges automatically included parents and continues after a candidate does not fit", () => {
  const units = Array.from({ length: 5 }, (_, i) =>
    unit(`p${i}`, {
      sections: [{ resourceId: `p${i}#s`, title: "Detail" }],
    }),
  )
  units.push(unit("small"))
  const built = batch(units)
  const scores = units.flatMap((_, i) => (i < 5 ? [0.01, 0.99 - i * 0.01] : [0.9]))
  const plan = evaluateLookupPlan(answers(built, scores), built, planner)
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, ["p0", "p0#s", "p1", "p1#s", "p2", "p2#s", "p3", "p3#s"])
  assert.equal(selection(plan).deliverIds.length, 8)
  const leavingOne = batch([
    unit("a"),
    unit("b"),
    unit("c"),
    unit("d"),
    unit("e"),
    unit("f"),
    unit("g"),
    sectioned(),
    unit("last"),
  ])
  const filled = evaluateLookupPlan(answers(leavingOne, [1, 1, 1, 1, 1, 1, 1, 0.01, 0.99, 0.98]), leavingOne, planner)
  assert.deepEqual(selection(filled).deliverIds, ["a", "b", "c", "d", "e", "f", "g", "last"])
})

test("notes have their own top-eight budget and fallback is probability ordered", () => {
  const built = batch([unit("entry")], {
    notes: Array.from({ length: 11 }, (_, i) => ({ key: `n${i}`, summary: "Past." })),
  })
  const plan = evaluateLookupPlan(
    answers(built, [0.5, ...Array.from({ length: 11 }, (_, i) => 0.8 + i * 0.01)]),
    built,
    planner,
  )
  assert.equal(plan.kind, "escalate")
  assert.deepEqual(selection(plan).deliverIds, [])
  assert.deepEqual(selection(plan).noteKeys, ["n10", "n9", "n8", "n7", "n6", "n5", "n4", "n3"])
  assert.ok(plan.lines.every((line) => line.read === undefined))
})

test("notes are deduplicated before the eight-key budget is spent", () => {
  const built = batch([], {
    notes: [
      { key: "same", summary: "First." },
      { key: "same", summary: "Repeated." },
      ...Array.from({ length: 8 }, (_, i) => ({ key: `n${i}`, summary: "Past." })),
    ],
  })
  const plan = evaluateLookupPlan(
    answers(
      built,
      Array.from({ length: 10 }, (_, i) => 1 - i * 0.01),
    ),
    built,
    planner,
  )
  assert.deepEqual(selection(plan).noteKeys, ["same", "n0", "n1", "n2", "n3", "n4", "n5", "n6"])
})

test("a rejected delivery plan escalates and retains other validated candidates", () => {
  const built = batch([unit("bad"), unit("good")])
  const plan = evaluateLookupPlan(answers(built, [0.99, 0.95]), built, (refs) =>
    refs.includes("bad") ? { ok: false, code: "unavailable_resource", message: "Unavailable." } : planner(refs),
  )
  assert.ok(plan.kind === "escalate")
  assert.equal(plan.reason, "planner-rejected")
  assert.deepEqual(plan.fallback.deliverIds, ["good"])
  assert.ok(plan.lines.every((line) => line.read === undefined))
})

test("triage leaves a real lookup's residency, disclosures and deliveries untouched", () => {
  const parent: Resource = {
    resourceId: ResourceId.make("card:archive"),
    title: "Archive",
    text: "Archive body.",
    revision: "1",
    source: "card",
    access: { model: true, player: false },
    activation: "on_demand",
    residency: "turn",
    disclosures: [],
  }
  const child: Resource = {
    ...parent,
    resourceId: ResourceId.make("card:archive#north"),
    title: "North",
    text: "North body.",
    of: parent.resourceId,
  }
  for (const injected of [[], [freeze(parent)]]) {
    const lookup = contextLookup([parent, child], injected)
    const before = lookup.units()
    const built = batch(before)
    const plan = evaluateLookupPlan(
      answers(
        built,
        Object.keys(built.questions).map((_, i) => (i === 0 && !injected.length ? 0.8 : 0.99)),
      ),
      built,
      lookup.planDeliveries,
    )
    assert.equal(plan.kind, "settled")
    assert.deepEqual(lookup.units(), before)
    assert.deepEqual(lookup.delivered, [])
    assert.deepEqual(lookup.disclosures, [])
    assert.deepEqual(
      selection(plan).deliverIds,
      injected.length ? [child.resourceId] : [parent.resourceId, child.resourceId],
    )
    assert.ok(lookup.planDeliveries(selection(plan).deliverIds).ok)
  }
})

test("an empty batch settles without consulting the delivery planner", () => {
  const built = batch([])
  const plan = evaluateLookupPlan({}, built, () => assert.fail("No selection needs planning."))
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, [])
  assert.deepEqual(selection(plan).noteKeys, [])
})

test("slow lookup prompts preserve subject context and the parent judge contract", () => {
  for (const prompt of [CODE_MODE_PROMPTS.lookupObj, CODE_MODE_PROMPTS.lookupAgent]) {
    assert.match(prompt, /title and summary describe its subject/)
    assert.match(prompt, /question replaces default relevance/)
    assert.match(prompt, /bare name mention does not bypass its judge/)
    assert.match(prompt, /child #section of an unheld.*parent's judge to hold/)
    assert.match(prompt, /directly or indirectly involves them/)
  }
})
