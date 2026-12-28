import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { contextLookup, freeze, type Resource, type RetrievalUnit } from "../src/context.ts"
import { ResourceId } from "../src/ids.ts"
import { HI, LOOKUP_LO } from "../src/decision-thresholds.ts"
import { lookupTask, hostApi } from "../src/context-engine/prompts.ts"
import {
  buildLookupQuestions,
  evaluateLookupPlan,
  CUSTOM_JUDGE_ASK,
  DEFAULT_RELEVANCE_ASK,
  SECTION_RELEVANCE_ASK,
  DECISION_MAX_CHARS,
  DECISION_MAX_QUESTIONS,
  type BuildLookupQuestionsInput,
  type LookupQuestionBatch,
  type DeliveryPlanner,
} from "../src/lookup-triage.ts"

const unit = (id: string, patch: Partial<RetrievalUnit> = {}): RetrievalUnit => ({
  resourceId: id,
  title: id,
  ...patch,
})
const batch = (
  units: readonly RetrievalUnit[],
  patch: Partial<BuildLookupQuestionsInput> = {},
): LookupQuestionBatch => {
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
const sectioned = (judge?: string): RetrievalUnit =>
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
  assert.equal(
    built.questions.u1.instructions,
    `${SECTION_RELEVANCE_ASK}\n分节：Northern exemptions\n所属资料：Imperial Archive\n所属资料摘要：Provincial tax records.`,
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

test("invocation-only input uses the same Continue line as the slow lookup request", () => {
  const built = batch([unit("entry")], {
    scene: "The empty square.",
    input: { invoke: ["card:archive"] },
    invoked: [{ resourceId: "card:archive", title: "Archive", text: "The ferry toll is twenty coins." }],
  })
  assert.match(built.state, /<input>\s*Continue\.\s*<\/input>/)
  assert.match(built.state, /<recalled_context>[\s\S]*The ferry toll is twenty coins\.[\s\S]*<\/recalled_context>/)
  assert.ok(built.state.length > 0)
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

test("inputless turns ask only nonresident entry judges and dormant notes", () => {
  const built = batch(
    [
      unit("plain", { sections: [{ resourceId: "plain#s", title: "Input-only section" }] }),
      sectioned("Does the current scene require the archive?"),
      unit("resident", { resident: true, sections: [{ resourceId: "resident#s", title: "Resident section" }] }),
    ],
    {
      scene: "The keeper remains beside the gate.",
      input: {},
      hasInput: false,
      notes: [{ key: "gate/history", summary: "A prior gate incident." }],
    },
  )
  assert.deepEqual(
    built.asked.map((item) => item.resourceId),
    ["parent"],
  )
  assert.equal(built.askedNotes.length, 1)
  assert.equal(Object.keys(built.questions).length, 2)
  assert.match(built.questions.u0.instructions, /本轮 <input>（若有）/)
  assert.doesNotMatch(built.questions.u0.instructions, /Input-only section|Resident section/)
  assert.doesNotMatch(built.questions.n0.instructions, /<input> 玩家的言行/)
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

test("serialized evidence can put an otherwise complete decision request over budget", () => {
  const units = [unit("source"), unit("target")]
  const input = { scene: "", input: { text: "a" }, hasInput: true, units }
  const { state, questions } = batch(units, input)
  input.input.text += "x".repeat(DECISION_MAX_CHARS - JSON.stringify({ state, questions }).length)
  assert.ok("questions" in buildLookupQuestions(input))
  const evidence = new Map([["target", { sourceId: "source", quote: '"yes"' }]])
  assert.deepEqual(buildLookupQuestions({ ...input, evidence }), { skipped: "decision-budget-exceeded" })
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
      [LOOKUP_LO, HI],
      [LOOKUP_LO, HI],
      [LOOKUP_LO, HI],
    ],
  )
  assert.deepEqual(
    plan.lines.map((line) => line.read),
    [true, undefined, true],
  )
})

test("uncertain, missing and invalid probabilities escalate with only confident fallback items", () => {
  for (const value of [LOOKUP_LO, HI, 0.5, undefined, null, "0.9", NaN, Infinity, -0.1, 1.1]) {
    const built = batch([unit("sure"), unit("uncertain")])
    const plan = evaluateLookupPlan(answers(built, [0.95, value]), built, planner)
    assert.equal(plan.kind, "escalate")
    assert.ok(plan.kind === "escalate")
    assert.equal(plan.reason, "uncertain")
    assert.deepEqual(plan.fallback.deliverIds, ["sure"])
    assert.ok(plan.lines.every((line) => line.read === undefined))
  }
})

test("an uncertain parent its own section already carries does not escalate", () => {
  const built = batch([sectioned()])
  const plan = evaluateLookupPlan(answers(built, [0.5, 0.95]), built, planner)
  assert.equal(plan.kind, "settled")
  assert.deepEqual(selection(plan).deliverIds, ["parent", "parent#north"])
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

test("overflow escalates and fallback charges unheld parents before filling remaining slots", () => {
  const units = Array.from({ length: 5 }, (_, i) =>
    unit(`p${i}`, {
      sections: [{ resourceId: `p${i}#s`, title: "Detail" }],
    }),
  )
  units.push(unit("small"))
  const built = batch(units)
  const scores = units.flatMap((_, i) => (i < 5 ? [0.01, 0.99 - i * 0.01] : [0.9]))
  const plan = evaluateLookupPlan(answers(built, scores), built, planner)
  assert.ok(plan.kind === "escalate")
  assert.equal(plan.reason, "selection-overflow")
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
  assert.ok(filled.kind === "escalate")
  assert.equal(filled.reason, "selection-overflow")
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
  assert.ok(plan.kind === "escalate")
  assert.equal(plan.reason, "selection-overflow")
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

test("an empty question batch is skipped before reaching the decision adapter", () => {
  assert.deepEqual(buildLookupQuestions({ scene: "", input: {}, hasInput: false, units: [] }), {
    skipped: "no-questions",
  })
})

test("a definite parent-judge miss makes child scores irrelevant to escalation", () => {
  for (const childProbability of [0.95, 0.4, 0.1]) {
    const built = batch([sectioned("Does this scene concern the archive?")])
    const plan = evaluateLookupPlan(answers(built, [0.01, childProbability]), built, planner)
    assert.equal(plan.kind, "settled", `child probability ${childProbability}`)
    assert.deepEqual(selection(plan).deliverIds, [])
  }
})

test("section excerpts inform only their own question and never replace the visible label", () => {
  const built = batch([
    unit("archive", {
      title: "Archive",
      sections: [{ resourceId: "archive#s", title: "", excerpt: "North ledger records the ferry toll." }],
    }),
  ])
  assert.equal(built.asked[1].label, "Archive › archive#s")
  assert.equal(
    built.questions.u1.instructions,
    `${SECTION_RELEVANCE_ASK}\n分节：archive#s\n分节摘录：North ledger records the ferry toll.\n所属资料：Archive`,
  )
  const resident = batch([
    unit("resident", {
      title: "Resident archive",
      resident: true,
      excerpt: "The parent body remains useful subject context.",
      sections: [{ resourceId: "resident#s", title: "Toll ledger" }],
    }),
  ])
  assert.match(resident.questions.u0.instructions, /The parent body remains useful subject context\./)
})

test("context lookup keeps excerpts out of catalog and search results", () => {
  const parent = {
    resourceId: ResourceId.make("card:archive"),
    title: "Archive",
    text: "North ledger records the ferry toll.",
    revision: "parent",
    source: "card" as const,
    access: { model: true, player: false },
    activation: "on_demand" as const,
    residency: "window" as const,
    disclosures: [],
  }
  const section = {
    ...parent,
    resourceId: ResourceId.make("card:archive#north"),
    title: "",
    text: "Dock tax paid in winter.",
    revision: "section",
    of: parent.resourceId,
  }
  const lookup = contextLookup([parent, section], [])
  assert.doesNotMatch(JSON.stringify(lookup.units()), /North ledger records|Dock tax paid/)
  assert.doesNotMatch(JSON.stringify(lookup.catalog("North ledger", "direct")), /North ledger records|Dock tax paid/)
  assert.doesNotMatch(JSON.stringify(lookup.search("North ledger")), /North ledger records|Dock tax paid/)
  assert.match(lookup.retrievalUnits()[0].excerpt ?? "", /North ledger records/)
  assert.match(lookup.retrievalUnits()[0].sections?.[0].excerpt ?? "", /Dock tax paid/)
  assert.match(hostApi("lookup")!, /judge\?: string/)
  assert.doesNotMatch(hostApi("lookup")!, /excerpt/)
})

test("slow lookup prompts preserve subject context and the parent judge contract", () => {
  for (const prompt of [lookupTask({}), lookupTask({ agent: true })]) {
    assert.match(prompt, /title and summary give subject context/)
    assert.match(prompt, /\[judge: \.\.\.\] replaces default relevance/)
    assert.match(prompt, /A name alone does not pass it/)
    assert.match(prompt, /child #section of an unheld judged entry also requires its parent's judge/)
    assert.match(prompt, /directly or indirectly involves them/)
  }
})
