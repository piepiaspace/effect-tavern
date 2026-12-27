import assert from "node:assert/strict"
import { fake, fakeDecision, type FakeReply } from "@effect-tavern/provider"
import { lookup, type LookupInput } from "@effect-tavern/sdk/context"
import { compileOffstagePrompt } from "@effect-tavern/sdk/prompt"
import { test } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"

const quote = "The diver rescued Lee."
const card = {
  ...chat,
  lore: [
    { id: "diver", title: "Diver", text: "She lives by the sea.", judge: "Is the rescue relevant?" },
    { id: "log", title: "Log", summary: "Tides", text: "Low tide. " + quote },
    { id: "map", title: "Map", text: "A blue island." },
    { id: "private", text: "Closed log.", access: { model: false, player: true } },
  ],
}
const lead = { resourceId: "card:diver", evidence: { sourceId: "card:log", quote } }
const task = { card, input: { text: "Who rescued Lee?" }, leads: [lead] } satisfies LookupInput
const commit = (input: object): FakeReply => ({ text: "", toolCalls: [{ name: "commit", input }] })
const note = { key: "port", summary: "Harbor", text: "Old port.", turnRefs: [1] }
const selection = { deliver: ["card:diver"] }
const scores = (questions: object, ps: readonly number[]) =>
  Object.fromEntries(
    Object.keys(questions).map((key, i) => [key, { type: "boolean" as const, probability: ps[i] ?? 0.01 }]),
  )
const preview = (input: LookupInput) => JSON.stringify(compileOffstagePrompt({ stage: "lookup", input }).messages)

test("lookup exposes only this turn's fields in direct and agent requests, including the compiled prompt", async () => {
  for (const execution of ["direct", "agent"] as const) {
    const input = { ...task, execution, turns: [{ id: 1, prose: "At sea." }], notes: [note] }
    const compiled = preview(input)
    assert.match(compiled, /card:diver .*\[from card:log\]/)
    assert.doesNotMatch(compiled, /recallNotes|<notes>|citeLeads/)
    let calls = 0
    const out = await lookup({
      ...input,
      model: fake((o) => {
        calls++
        const wire = JSON.stringify([o.tools, o.responseFormat])
        assert.doesNotMatch(wire, /recallNotes|notes_read/)
        assert.doesNotMatch(wire, /citeLeads/)
        assert.match(JSON.stringify(o.prompt), /The diver rescued Lee/)
        assert.match(JSON.stringify(o.prompt), /at most 8 resource slots/)
        assert.match(JSON.stringify(o.prompt), /Is the rescue relevant/)
        return execution === "agent" ? commit(selection) : { text: JSON.stringify(selection) }
      }),
    })
    assert.equal(calls, 1)
    assert.deepEqual(
      out.deliveries.map((d) => d.resourceId),
      ["card:diver"],
    )
    assert.deepEqual(out.disclosures, [{ id: "diver", layer: 1 }])
    assert.ok(!("citations" in out))
  }
})

test("decision sees verified evidence on both subjects and keeps the full scope and the author's judge", async () => {
  let asked = 0
  let slow = 0
  const out = await lookup({
    ...task,
    notes: [note],
    decision: fakeDecision(({ questions }) => {
      asked++
      assert.deepEqual(Object.keys(questions), ["u0", "u1", "u2", "n0"])
      assert.match(questions.u0.instructions, /判据：Is the rescue relevant/)
      for (const id of ["u0", "u1"]) assert.ok(questions[id].instructions.includes(quote))
      for (const id of ["u2", "n0"]) assert.ok(!questions[id].instructions.includes(quote))
      return scores(questions, [0.99, 0.92])
    }),
    model: fake(() => {
      slow++
      return { text: "{}" }
    }),
  })
  assert.deepEqual([asked, slow], [1, 0])
  assert.deepEqual(
    out.deliveries.map((d) => d.resourceId),
    ["card:diver", "card:log"],
  )
})

const journal = {
  id: "journal",
  title: "Journal",
  text: "Face only.",
  sections: [{ id: "page", title: "Page", text: "Page only." }],
}
const page = "card:journal#page"

test("an unread section keeps its parent and judge, even when the hint points at the section alone", async () => {
  for (const resident of [false, true]) {
    const face = resident ? { activation: "always" as const } : { judge: "Is the log needed?" }
    const input = {
      ...task,
      card: { ...card, lore: [...card.lore, { ...journal, ...face }] },
      leads: [{ resourceId: page, evidence: lead.evidence }],
      execution: "direct" as const,
    }
    const prompt = preview(input)
    assert.match(prompt, /card:journal \|.*card:diver \|/)
    assert.match(prompt, /card:journal#page \| Journal › Page \[from card:log\]/)
    assert.match(prompt, resident ? /resident: sections only/ : /judge: Is the log needed/)
    const out = await lookup({ ...input, model: fake(() => ({ text: JSON.stringify({ deliver: [page] }) })) })
    assert.deepEqual(
      out.deliveries.map((d) => d.resourceId),
      resident ? [page] : ["card:journal", page],
    )
    if (resident) continue
    let calls = 0
    const veto = await lookup({
      ...input,
      decision: fakeDecision(({ questions }) => {
        calls++
        assert.match(questions.u3.instructions, /判据：Is the log needed/)
        assert.ok(questions.u3.instructions.includes(quote) && questions.u4.instructions.includes(quote))
        return scores(questions, [0, 0, 0, 0, 1])
      }),
      model: fake(() => ({ text: JSON.stringify({ deliver: [page] }) })),
    })
    assert.equal(calls, 1)
    assert.deepEqual(veto.deliveries, [])
  }
})

test("only the current unguarded source body may supply an excerpt, including section sources", () => {
  const guarded = { ...journal, id: "guarded", judge: "Open?", sections: [{ id: "s", text: "Guarded." }] }
  const book = { ...card, lore: [...card.lore, journal, guarded] }
  for (const [sourceId, quote] of [
    ["card:private", "Closed log."],
    ["card:log", "Made up."],
    ["card:diver", "She lives by the sea."],
    ["card:map", "A blue island."],
    [page, "Face only."],
    ["card:guarded#s", "Guarded."],
    ["card:log", " "],
  ]) {
    const prompt = preview({ ...task, card: book, leads: [{ resourceId: "card:map", evidence: { sourceId, quote } }] })
    assert.doesNotMatch(prompt, /\[from |Closed log|Made up|She lives by the sea|Guarded\./)
  }
  const prompt = preview({
    ...task,
    card: book,
    leads: [
      { resourceId: "card:private", evidence: lead.evidence },
      { resourceId: "card:map", evidence: { sourceId: page, quote: "Page only." } },
    ],
  })
  assert.doesNotMatch(prompt, /card:private|The diver rescued Lee/)
  assert.match(prompt, /card:map \| Map \[from card:journal#page\].*Page only/)
})

test("dormant keys and deliveries validate together and probes still see entries outside the shortlist", async () => {
  let n = 0
  const out = await lookup({
    ...task,
    execution: "agent",
    notes: [note],
    model: fake((o) => {
      assert.match(JSON.stringify(o.tools), /recallNotes/)
      if (++n === 1) return { text: "", toolCalls: [{ name: "lore_read", input: { ids: ["card:map"] } }] }
      if (n === 2) {
        assert.match(JSON.stringify(o.prompt), /A blue island/)
        return commit({ ...selection, recallNotes: ["explanation"] })
      }
      assert.match(JSON.stringify(o.prompt), /invalid_commit/)
      return commit({ deliver: ["card:map"], recallNotes: ["port"] })
    }),
  })
  assert.equal(n, 3)
  assert.deepEqual(out.disclosures, [{ id: "map", layer: 1 }])
  assert.deepEqual(
    out.recalledNotes.map((n) => n.key),
    ["port"],
  )
})

test("an over-budget pool bypasses decision and agents can probe beyond visible leads", async () => {
  const more = Array.from({ length: 201 }, (_, i) => ({
    id: "r" + i,
    title: "Entry " + i,
    text: "Background " + i,
    summary: "s".repeat(190),
  }))
  const leads = more.slice(0, 45).map((r) => ({ resourceId: "card:" + r.id, evidence: lead.evidence }))
  const input = { ...task, card: { ...card, lore: [...card.lore, ...more] }, leads, execution: "agent" as const }
  const before = compileOffstagePrompt({ stage: "lookup", input })
  const visible = JSON.stringify(before.messages)
  assert.match(visible, /card:r0 /)
  assert.doesNotMatch(visible, /card:r44 |card:r79 /)
  let calls = 0
  let decisions = 0
  const out = await lookup({
    ...input,
    decision: fakeDecision(() => {
      decisions++
      return {}
    }),
    model: fake((o) => {
      if (++calls === 1) {
        return { text: "", toolCalls: [{ name: "lore_read", input: { ids: ["card:r79"] } }] }
      }
      assert.match(JSON.stringify(o.prompt), /Background 79/)
      return commit({ deliver: ["card:r79"] })
    }),
  })
  assert.equal(decisions, 0)
  assert.equal(calls, 2)
  assert.equal(out.deliveries[0].resourceId, "card:r79")
})

test("nine resources fail as a unit, including automatically required parents", async () => {
  const more = Array.from({ length: 7 }, (_, i) => ({ id: "e" + i, text: "Page " + i }))
  const deliver = [...more.map((r) => "card:" + r.id), "card:journal#page"]
  const out = await lookup({
    card: { ...chat, lore: [...more, journal] },
    input: task.input,
    execution: "direct",
    model: fake(() => ({ text: JSON.stringify({ deliver }) })),
  })
  assert.equal(out.stages.lookup?.status, "failed")
  assert.match(out.stages.lookup?.error ?? "", /at most 8/)
  assert.deepEqual([out.deliveries, out.disclosures], [[], []])
})

test("a ninth decision hit requires a slow choice, with a bounded fallback only on failure", async () => {
  const lore = Array.from({ length: 9 }, (_, i) => ({ id: "e" + i, text: "Page " + i }))
  for (const failed of [false, true]) {
    let calls = 0
    const out = await lookup({
      card: { ...chat, lore },
      input: task.input,
      execution: "direct",
      decision: fakeDecision(({ questions }) =>
        scores(
          questions,
          lore.map((_, i) => 1 - i / 100),
        ),
      ),
      model: fake(() => {
        calls++
        return { text: JSON.stringify({ deliver: failed ? ["card:missing"] : ["card:e8"] }) }
      }),
    })
    assert.ok(calls > 0)
    assert.equal(out.stages.lookup?.status, failed ? "failed" : undefined)
    const ids = failed ? lore.slice(0, 8).map((r) => r.id) : ["e8"]
    assert.deepEqual(
      out.deliveries.map((d) => d.resourceId),
      ids.map((id) => "card:" + id),
    )
    assert.deepEqual(
      out.disclosures.map((d) => d.id),
      ids,
    )
  }
})
