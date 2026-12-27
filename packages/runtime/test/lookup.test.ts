import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { PackId, ResourceId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { fake, fakeDecision, type BoundDecision, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { makeSession, outcome, type Event } from "../src/session.ts"
import {
  CATALOG_CHARS,
  catalogBlock,
  catalogEntry,
  contextLookup,
  freeze,
  loreResource,
  resourcesAt,
  revision,
  residentOn,
  sectionResources,
  type Resource,
} from "../src/context.ts"
import { checkLeads } from "../src/context-engine/leads.ts"
import { snapshot } from "../src/log.ts"
import type { PackEntry } from "../src/layer.ts"
import type { Card } from "../src/card.ts"
import { buildLookupQuestions } from "../src/lookup-triage.ts"
import { makeLore } from "../src/lore.ts"
import { chat } from "./cards/index.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const lore = (id: string, body = `${id} body`): Card["lore"][number] => ({
  id,
  title: body,
  layers: [body],
  unlock: { all: [] },
  offer: { any: [] },
})
// more units than a catalog lists whole (context.ts CATALOG_UNITS = 256)
const filler = Array.from({ length: 257 }, (_, i) => lore(`filler${i}`, "Filler."))
const fixture = (
  entries: Card["lore"],
  answer: (o: FakeCall, n: number) => FakeReply,
  decision?: () => BoundDecision | undefined,
  opening = "opening",
  /** Pads the catalog past what a request can list whole: exercises lookup with a partial catalog. */
  codeMode = false,
) => {
  let n = 0
  const lookup: FakeCall[] = []
  const calls: Extract<Event, { kind: "call" }>[] = []
  const light = fake((o) => {
    lookup.push(o)
    return answer(o, n++)
  })
  const other = fake((o) => defaultAnswer(readStage(o), { notes: "a note" }))
  const S = makeSession({
    card: { ...chat, pipeline: { lookup: "agent" }, lore: codeMode ? [...entries, ...filler] : entries, theaters: [] },
    rows: () => ({}),
    model: (p) => (p === "lookup" ? light : other),
    decision,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  const g = laid(S, { text: opening }).node!
  const go = (s: ReturnType<typeof S.perform>) =>
    Effect.runPromise(
      outcome(
        s.pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "call") calls.push(e)
            }),
          ),
        ),
      ),
    )
  return { S, g, go, lookup, calls }
}
const deliver = (ids: readonly string[]): FakeReply => ({
  text: "",
  toolCalls: [{ name: "commit", input: { deliver: ids } }],
})
const runCode = (code: string): FakeReply => ({ text: "", toolCalls: [{ name: "code_run", input: { code } }] })
const done = deliver([])
const entries = [lore("a", "A points to card:b."), lore("b", "B points to card:c."), lore("c"), lore("d")]
// A standing card face exposes sections on turn one. Disabling its parent and a layered entry
// after saving retires their live context, including window snapshots, but keeps the recorded turn replayable.
test("A standing card face exposes sections on turn one", async () => {
  const atlas: Card["lore"][number] = {
    id: "atlas",
    title: "Atlas",
    text: "Standing atlas body.",
    activation: "always",
    sections: [{ id: "dock", title: "Dock", text: "Dock coordinates." }],
  }
  const growing: Card["lore"][number] = {
    id: "growing",
    activation: "always",
    layers: ["First clue.", "Second clue.", "Last clue."],
    offer: { all: [] },
  }
  const tail = { id: "closing", activation: "always", at: "tail", text: "Close the scene." } as const
  const f = fixture([atlas, growing, tail], () => deliver(["card:atlas#dock"]))
  const first = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "visit the docks" } }))
  const lookup = JSON.stringify(f.lookup[0].prompt)
  assert.ok(lookup.includes("resident: sections only") && lookup.includes("card:atlas#dock"))
  assert.ok(!lookup.includes(tail.text))
  assert.deepEqual([...new Set(first.deliveries.map((d) => d.resourceId))].sort(), ["card:atlas#dock", "card:growing"])
  assert.ok(!first.read.some((d) => d.id === atlas.id))
  const messages = f.calls.find((c) => c.phase === "narrate")!.msgs
  const head = JSON.stringify(messages[0])
  assert.ok(head.includes(atlas.text!) && !head.includes("First clue.") && !head.includes(tail.text))
  assert.ok(JSON.stringify(messages.slice(1)).includes(tail.text))
  const seen: string[] = []
  const reopened = makeSession({
    card: { ...chat, lore: [atlas, growing].map((e) => ({ ...e, enabled: false })), theaters: [] },
    rows: () => ({}),
    store: { read: () => snapshot(f.S.log), write: () => {} },
    model: () =>
      fake((o) => {
        seen.push(JSON.stringify(o.prompt))
        return defaultAnswer(readStage(o))
      }),
  })
  const next = await f.go(reopened.perform({ kind: "advance", parent: first.id, input: { text: "continue" } }))
  assert.deepEqual(next.deliveries, [])
  assert.deepEqual(next.read, [])
  assert.doesNotMatch(seen.join(" "), /Standing atlas body|Dock coordinates|First clue|Last clue/)
  assert.deepEqual(reopened.log.nodes.get(first.id)!.deliveries, first.deliveries)
  const replay = await f.go(reopened.perform({ kind: "reword", node: first.id }))
  assert.deepEqual(replay.deliveries, first.deliveries)
})

test("Multi-hop follows code_run inspect then commit", async () => {
  const f = fixture(
    entries,
    (o, n) => {
      if (n) {
        const toolResults = o.prompt.filter((m) => m.role === "tool")
        assert.ok(toolResults.length)
        assert.doesNotMatch(JSON.stringify(toolResults), /"sandbox"|"calls"|"console"|"decideUsage"/)
      }
      return n === 0 ? runCode('return await host.lore.search("A points")') : deliver(["card:a", "card:b"])
    },
    undefined,
    "opening",
    true,
  )
  const t = await f.go(
    f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "about a", note: "look carefully" } }),
  )
  assert.equal(f.lookup.length, 2)
  assert.deepEqual(
    t.read.map((d) => d.id),
    ["a", "b"],
  )
  assert.deepEqual(
    t.deliveries.map((d) => d.resourceId),
    ["card:a", "card:b"],
  )
  const trace = f.calls.find((c) => c.phase === "lookup")!.out as { trace: { calls: unknown[] }[] }
  assert.equal(trace.trace.flatMap((s) => s.calls).length, 2)
  assert.match(JSON.stringify(trace.trace[0]?.calls[0]), /"detail":\{"calls"/)
  const reword = await f.go(f.S.perform({ kind: "reword", node: t.id }))
  assert.equal(f.lookup.length, 2)
  assert.deepEqual(reword.deliveries, t.deliveries)
})

test("The journal keeps both versions if lookup reads layer 1 before the gate offers layer 2", async () => {
  const f = fixture(
    [
      {
        ...lore("layered", "BASE"),
        access: { model: true, player: true },
        layers: ["BASE", "DEEP"],
        offer: { all: [] },
      },
    ],
    () => deliver(["card:layered"]),
  )
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.deepEqual(
    t.deliveries.map((d) => d.text),
    ["BASE", "BASE\n\nDEEP"],
  )
  assert.equal(t.deliveries[1].superseded, t.deliveries[0].revision)
  const edited = await f.go(
    f.S.perform({ kind: "edit", node: t.id, input: { text: "find", invoke: [ResourceId.make("card:layered")] } }),
  )
  assert.deepEqual(edited.deliveries, t.deliveries) // keep both revisions, their order and superseded evidence

  assert.deepEqual((await f.go(f.S.perform({ kind: "reword", node: t.id }))).deliveries, t.deliveries)
})

test("Adding a player pin to an automatically delivered resource does not append the same version again", async () => {
  const f = fixture([{ ...lore("shared"), activation: "always", access: { model: true, player: true } }], () => done)
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "go" } }))
  const edited = await f.go(
    f.S.perform({ kind: "edit", node: t.id, input: { text: "go", invoke: [ResourceId.make("card:shared")] } }),
  )
  assert.equal(t.deliveries.length, 0)
  assert.deepEqual(edited.deliveries, t.deliveries)
})

test("Recoverable permission errors return to the model; forbidden text never reaches a tool response", async () => {
  const f = fixture(
    [
      ...entries,
      { ...lore("locked", "LOCKED BODY"), unlock: { any: [] } },
      { ...lore("private", "PLAYER ONLY"), access: { model: false, player: true } },
    ],
    (_, n) =>
      n === 0
        ? runCode('return await host.lore.read(["card:locked", "card:a"])')
        : n === 1
          ? runCode('return await host.lore.read(["card:private"])')
          : deliver(["card:a"]),
    undefined,
    "opening",
    true,
  )
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.deepEqual(t.read, [{ id: "a", layer: 1 }])
  assert.ok(JSON.stringify(f.lookup[1].prompt).includes("unavailable"))
  assert.ok(!JSON.stringify(f.lookup).includes("LOCKED BODY"))
  assert.ok(!JSON.stringify(f.lookup).includes("PLAYER ONLY"))
})

// A huge catalog is incomplete: the first request carries the counts by source and the host's top 8 for the input,
// never the whole list, and the decision model is never asked (#168).
test("a large catalog, native lore_search and Code Mode report the same full match count", async () => {
  const large = Array.from({ length: 2000 }, (_, i) => ({ ...lore(`entry${i}`), title: `Shared hook ${i}.` }))
  let asked = 0
  const never = fakeDecision(() => {
    asked++
    return {}
  })
  const f = fixture(
    large,
    (_, n) => {
      if (n === 0) return { text: "", toolCalls: [{ name: "lore_search", input: { query: "shared" } }] }
      if (n === 1) return runCode('return await host.lore.search("shared", 16)')
      return done
    },
    () => never,
  )
  await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "shared hook" } }))
  assert.equal(asked, 0)
  assert.ok(!f.calls.some((c) => c.via))
  const first = JSON.stringify(f.lookup[0])
  assert.ok(first.length < 16000)
  assert.ok(first.includes("2000 entries available, too many to list. By source: 2000 from card"))
  assert.ok(first.includes("Matching <input> (8 of 2000):"))
  assert.ok(first.includes("card:entry0 | Shared hook 0.") && first.includes("card:entry7 "))
  assert.ok(!first.includes("card:entry8 ") && !first.includes("entry1999"))
  const results = f.lookup[2].prompt.filter((m) => m.role === "tool")
  assert.equal(results.length, 2)
  for (const [i, tool] of results.entries()) {
    const part = (tool.content as readonly { output: { value: string } }[])[0]
    const { hits, matched, truncated } = JSON.parse(part.output.value).value
    assert.equal(hits.length, i === 0 ? 8 : 16)
    assert.equal(hits[0].resourceId, "card:entry0")
    assert.equal(matched, 2000)
    assert.equal(truncated, true)
  }
})

test("partial catalog counts each visible parent once, even for matches beyond the top eight", () => {
  const entries = Array.from({ length: 260 }, (_, i) =>
    loreResource({ id: "e" + i, layers: [i < 10 ? "Harbor" : "Inland"], ...(i === 9 && { judge: "At sea?" }) }, 1),
  )
  const lookup = contextLookup(entries, [])
  const { suggested } = checkLeads(lookup, [entries[0], entries[9], entries[9]])
  const view = lookup.catalog("Harbor", "agent", suggested)
  assert.ok(!view.complete)
  const block = catalogBlock(view)
  assert.ok(block.includes("Suggested entries (2 of 2):"))
  assert.ok(block.includes("With a judge (1 of 1)"))
  assert.ok(block.includes("Matching <input> (9 of 10):"))
  assert.equal(view.matched.length, 7)
  assert.equal(block.match(/card:e9 /g)?.length, 1)
  assert.ok(catalogBlock(lookup.catalog("missing", "agent")).includes("Matching <input> (0 of 0)"))
  assert.ok(!catalogBlock(lookup.catalog("", "agent")).includes("Matching <input>"))
})

test("An incomplete catalog lists its judged entries whatever the input", () => {
  const big = Array.from({ length: 240 }, (_, i) =>
    loreResource(
      {
        id: `e${i}`,
        summary: "s".repeat(100),
        layers: ["body"],
        ...(i === 7 && { judge: "Is the caravan crossing the ford at night?" }),
      },
      1,
    ),
  )
  const l = contextLookup(big, [])
  const quiet = l.catalog("Go on.", "agent")
  assert.equal(quiet.complete, false)
  assert.deepEqual(!quiet.complete && quiet.judged.map((u) => u.resourceId), ["card:e7"])
  assert.ok(
    catalogBlock(quiet).includes(
      "card:e7 | " + "s".repeat(100) + " [judge: Is the caravan crossing the ford at night?]",
    ),
  )
  // a judged entry listed above is not listed again among the matches
  const named = l.catalog("e7", "agent")
  assert.ok(!named.complete && named.matched.length > 0 && named.matched.every((u) => u.resourceId !== "card:e7"))
})

test("A direct catalog lists 240 entries with 100-character summaries, where the agent loop's is cut (#366)", () => {
  const wide = Array.from({ length: 240 }, (_, i) =>
    loreResource({ id: `wide${i}`, summary: "s".repeat(100), layers: ["body"] }, 1),
  )
  const l = contextLookup(wide, [])
  assert.equal(l.catalog("find", "direct").complete, true)
  assert.equal(l.catalog("find", "agent").complete, false)
})

test("A complete catalog at its character bound still keeps the first request under the same 16000", async () => {
  const title = "x".repeat(150)
  const n = Math.floor(CATALOG_CHARS.agent / `card:wide000 | ${title}.\n`.length)
  const wide = Array.from({ length: n }, (_, i) => ({
    ...lore(`wide${String(i).padStart(3, "0")}`),
    title: `${title}.`,
  }))
  const f = fixture(wide, () => done)
  await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  const first = JSON.stringify(f.lookup[0])
  assert.ok(
    first.includes(`Available (${n}, complete):`) && first.includes(`card:wide${String(n - 1).padStart(3, "0")}`),
    String(n),
  )
  assert.ok(first.length < 16000, String(first.length))
})

test("ranked evidence survives both sides of each rendered catalog limit without duplicate rows", () => {
  const quote = 'A "bell" rang.\n' + "\\".repeat(65)
  const source = loreResource({ id: "source", layers: [quote] }, 1)
  const target = loreResource({ id: "target", title: "Tower", layers: ["Body"], judge: "At the tower?" }, 1)
  const lead = { resourceId: target.resourceId, evidence: { sourceId: source.resourceId, quote } }
  for (const mode of ["agent", "direct"] as const) {
    const limit = CATALOG_CHARS[mode]
    const more = Array.from({ length: mode === "agent" ? 40 : 190 }, (_, i) =>
      loreResource(
        {
          id: "r" + i,
          title: "Tower",
          layers: ["Body"],
          summary: "s".repeat(160),
        },
        1,
      ),
    )
    const render = (extra: number, withHint: boolean) => {
      const lookup = contextLookup([source, ...more, { ...target, title: target.title + "t".repeat(extra) }], [])
      const hints = withHint ? checkLeads(lookup, [lead, lead]).suggested : undefined
      return catalogBlock(lookup.catalog("Tower", mode, hints))
    }
    const fill = (remaining: number) => {
      for (const r of more) {
        const add = Math.min(remaining, 240 - r.summary!.length)
        r.summary += "s".repeat(add)
        remaining -= add
      }
      assert.equal(remaining, 0)
    }
    fill(limit - render(0, true).length)
    const exact = render(0, true)
    assert.equal(exact.length, limit)
    assert.match(exact, /complete\):\ncard:target \| Tower/)
    assert.ok(exact.includes(JSON.stringify(quote)))
    assert.match(render(1, false), /complete\):/)
    const over = render(1, true)
    fill(limit - render(0, false).length)
    assert.equal(render(0, false).length, limit)
    assert.match(render(1, false), /too many to list/)
    for (const block of [over, render(0, true), render(1, true)]) {
      assert.ok(block.length <= limit && block.length > limit - 500)
      assert.match(block, /too many to list/)
      assert.ok(block.includes("[judge: At the tower?] [from card:source] " + JSON.stringify(quote)))
      assert.equal(block.match(/card:target \|/g)?.length, 1)
    }
  }
})

test("a full list of leads leaves room for unlisted judges within both catalog budgets", () => {
  const ranked = Array.from({ length: 199 }, (_, i) =>
    loreResource({ id: "lead" + i, summary: "l".repeat(215), layers: ["Body"] }, 1),
  )
  const judges = Array.from({ length: 200 }, (_, i) =>
    loreResource({ id: "rule" + i, judge: "Does the tide matter?", summary: "j".repeat(215), layers: ["Body"] }, 1),
  )
  const omitted = loreResource({ id: "bell", title: "B".repeat(150), summary: "s".repeat(240), layers: ["Chime"] }, 1)
  for (const mode of ["agent", "direct"] as const) {
    const late = contextLookup([...ranked, judges[0], omitted], [])
    const tail = checkLeads(late, [...ranked, judges[0]])
    const catalog = late.catalog("Chime", mode, tail.suggested)
    assert.ok(!catalog.complete)
    assert.equal(catalog.judged[0]?.resourceId, "card:rule0")
    assert.ok(catalogBlock(catalog).includes("Matching <input> (0 of 1)"))
    assert.ok(catalogBlock(catalog).length <= CATALOG_CHARS[mode])
    for (const count of [2, judges.length]) {
      const lookup = contextLookup([...ranked, ...judges.slice(0, count)], [])
      const { suggested } = checkLeads(lookup, [judges[0], ...ranked])
      const view = lookup.catalog("Continue.", mode, suggested)
      assert.ok(!view.complete)
      assert.equal(view.judged[0]?.resourceId, "card:rule1")
      assert.equal(view.suggested?.[0]?.resourceId, "card:rule0")
      const block = catalogBlock(view)
      assert.equal(block.match(/card:rule0 \|/g)?.length, 1)
      assert.ok(block.includes(`With a judge (${view.judged.length + 1} of ${count}):`))
      assert.ok(block.includes(`Suggested entries (${view.suggested?.length} of 200):`))
      assert.ok(block.includes("[judge: Does the tide matter?]"))
      const limit = CATALOG_CHARS[mode]
      const spent = block.indexOf("With a judge (") - block.indexOf("Suggested entries (")
      assert.ok(spent > (count === 2 ? limit * 0.9 : limit * 0.6))
      assert.ok(block.length <= limit)
    }
  }
})

test("partial catalogs keep the requested sections and later leads ahead of unrelated siblings", () => {
  const entry = {
    id: "ledger",
    title: "Ledger",
    layers: ["At the pier."],
    judge: "At sea?",
    sections: Array.from({ length: 80 }, (_, i) => ({ id: "p" + i, title: "s".repeat(150), text: "Page." })),
  }
  const sections = sectionResources(entry, 1)
  const npc = loreResource({ id: "npc", title: "Keeper", layers: ["On duty."], summary: "k".repeat(225) }, 1)
  const parent = loreResource(entry, 1)
  const lookup = contextLookup([parent, ...sections, npc], [])
  const { suggested } = checkLeads(lookup, [sections[79], npc, sections[51]])
  const view = lookup.catalog("Ledger", "agent", suggested)
  assert.ok(!view.complete)
  const block = catalogBlock(view)
  assert.ok(block.includes("Suggested entries (2 of 2):"))
  assert.ok(block.includes("Matching <input> (1 of 1)"))
  assert.match(block, /card:ledger \| Ledger \[judge: At sea\?\]\n  card:ledger#p79 \|/)
  assert.deepEqual(
    view.suggested?.map((u) => u.resourceId),
    ["card:ledger", "card:npc"],
  )
  assert.deepEqual(
    view.suggested?.[0].sections?.map((s) => s.resourceId),
    ["card:ledger#p79", "card:ledger#p51"],
  )
  assert.doesNotMatch(block, /card:ledger#p0 /)
  assert.ok(block.length <= CATALOG_CHARS.agent)
  const full = lookup.catalog("Ledger", "direct", suggested)
  assert.ok(full.complete)
  assert.equal(full.units[0].sections?.length, 80)
  const both = checkLeads(lookup, [sections[79], parent])
  const explicit = catalogBlock(lookup.catalog("", "agent", both.suggested))
  assert.match(explicit, /card:ledger#p0 /)
  assert.ok(explicit.length > CATALOG_CHARS.agent - 250)
})

test("Infinite inspect loop is bounded at maxSteps=4", async () => {
  const f = fixture(
    entries,
    () => runCode('return { kind: "inspect", value: { probe: 1 } }'),
    undefined,
    "opening",
    true,
  )
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.equal(f.lookup.length, 4)
  assert.equal(t.deliveries.length, 0)
  assert.equal((f.calls.find((c) => c.phase === "lookup")!.out as { status: string }).status, "did_not_commit")
})

test("lookup can commit directly against the native schema even with a complete catalog", async () => {
  const f = fixture(entries, () => deliver(["card:a", "card:a"]))
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.equal(f.lookup.length, 1)
  const tools = f.lookup[0].tools
  assert.deepEqual(
    tools?.map((t) => t.name),
    ["code_run", "commit", "history_read", "history_search", "lore_read", "lore_search", "read_output", "state_diff"],
  )
  assert.doesNotMatch(JSON.stringify(tools?.at(-1)), /recallNotes|citeLeads/)
  assert.doesNotMatch(JSON.stringify(f.lookup[0].prompt), /recallNotes|namespace notes/)
  assert.match(JSON.stringify(f.lookup[0].prompt), /at most 8 resource slots/)
  assert.deepEqual(
    t.deliveries.map((d) => d.resourceId),
    ["card:a"],
  )
  const out = f.calls.find((c) => c.phase === "lookup")!.out as Record<string, unknown>
  assert.deepEqual(out["value"], { committed: true })
  assert.deepEqual(out["budget"], {
    maxSteps: 4,
    maxActiveComputeMs: 90000,
    maxTotalOutputTokens: 8192,
    maxStepInputTokens: 131072,
    maxTotalInputTokens: 524288,
  })
})

test("the last step keeps code_run on the wire and says it will not run, even after text and a rejected commit", async () => {
  const f = fixture(entries, (o, n) => {
    if (n === 0) return { text: "thinking" }
    if (n === 1) return deliver(["card:none"])
    if (n === 2) return runCode('return {deliver:["card:b"]}')
    assert.match(JSON.stringify(o.prompt), /invalid_commit/)
    assert.match(JSON.stringify(o.prompt.at(-1)), /last step: .*code_run.*will not run.*Call commit/)
    assert.deepEqual(
      o.tools?.map((t) => t.name),
      ["code_run", "commit", "history_read", "history_search", "lore_read", "lore_search", "read_output", "state_diff"],
    )
    return deliver(["card:a"])
  })
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.deepEqual(
    t.deliveries.map((d) => d.resourceId),
    ["card:a"],
  )
  assert.equal(f.lookup.length, 4)
})

test("a probe never delivers, even if its result has a valid commit shape", async () => {
  for (const code of [
    'return {deliver:["card:a"]}',
    'return {kind:"inspect",value:{deliver:["card:a"]}}',
    'return {kind:"commit",value:{deliver:["card:a"]}}',
  ]) {
    const f = fixture(entries, (_, n) => (n === 3 ? { text: "done" } : runCode(code)))
    const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
    assert.deepEqual(t.deliveries, [])
    assert.match(t.stages?.lookup?.error ?? "", /did_not_commit/)
    const out = f.calls.find((c) => c.phase === "lookup")!.out as Record<string, unknown>
    assert.equal(out["degraded"], undefined)
  }
})

test("Relabeling an entry or section keeps its delivered text resident", () => {
  // Relabeling an entry or section keeps its delivered text resident. Editing the body invalidates it.
  for (const source of ["card", "pack"] as const) {
    const face = { source, id: "opaque", layers: ["same body"] }
    const section = { id: "s", title: "old", text: "section body" }
    const held = [loreResource(face, 1), ...sectionResources({ ...face, sections: [section] }, 1)].map((r) => freeze(r))
    const renamed = [
      loreResource({ ...face, title: "new", summary: "updated" }, 1),
      ...sectionResources({ ...face, sections: [{ ...section, title: "new" }] }, 1),
    ]
    assert.deepEqual(contextLookup(renamed, held).readable(), [])
    assert.notEqual(loreResource({ ...face, layers: ["different body"] }, 1).revision, held[0].revision)
  }
})

test("A failed lookup degrades in place: the turn lands and marks the stage failed", async () => {
  const f = fixture(entries, () => {
    throw new Error("lookup transport failed")
  })
  const degraded = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.equal(f.S.log.nodes.size, 2)
  assert.equal(degraded.stages?.lookup?.status, "failed")
  assert.match(degraded.stages?.lookup?.error ?? "", /lookup transport failed/)
})

test("a fast decision failure leaves lookup successful when the slow stage commits", async () => {
  const f = fixture(
    entries,
    () => deliver(["card:a"]),
    () =>
      fakeDecision(() => {
        throw new Error("decision transport failed")
      }),
  )
  const node = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.deepEqual(
    node.deliveries.map((item) => item.resourceId),
    ["card:a"],
  )
  assert.equal(node.stages?.lookup?.status, "committed")
})

const r = (id: string, text: string, patch: Partial<Resource> = {}): Resource => ({
  resourceId: ResourceId.make(id),
  title: text.split(".")[0],
  text,
  revision: revision(text),
  source: "card",
  access: { model: true, player: false },
  activation: "on_demand",
  residency: "window",
  disclosures: [],
  ...patch,
})

test("search counts accessible parent entries in scope before limiting hits", () => {
  const cards = Array.from({ length: 8 }, (_, i) => r("card:dock" + i, "Dock"))
  const pack = r("pack:craft/dock8", "Dock", { source: "pack" })
  const hidden = r("card:hidden", "Dock", { access: { model: false, player: true } })
  const lookup = contextLookup([...cards, pack, hidden], [])
  const all = lookup.search("dock")
  assert.equal(all.hits.length, 8)
  assert.equal(all.matched, 9)
  assert.equal(all.truncated, true)
  const scoped = lookup.search("dock", "card")
  assert.equal(scoped.hits.length, 8)
  assert.equal(scoped.matched, 8)
  assert.equal(scoped.truncated, false)
  assert.equal(lookup.search("dock", "pack").matched, 1)
  assert.deepEqual(lookup.search("missing"), { hits: [], matched: 0, truncated: false })
})

test("Search promotes an exact name without losing single-character substring matches", () => {
  const lookup = contextLookup(
    [
      r("card:friend", "真理看着她。真理没有回答。", { title: "真理" }),
      r("card:hero", "沉默的船长。", { title: "理" }),
    ],
    [],
  )
  assert.deepEqual(
    lookup.search("理").hits.map((x) => x.resourceId),
    ["card:hero", "card:friend"],
  )
  assert.deepEqual(
    lookup.search("真理").hits.map((x) => x.resourceId),
    ["card:friend"],
  )
})

test("Search prefers a contiguous phrase to scattered repetitions in the same zone", () => {
  const lookup = contextLookup(
    [
      r("card:ore", "Brass is lighter than gold. Brass tarnishes.", { title: "Metals" }),
      r("card:gift", "She pocketed the brass lighter.", { title: "Inheritance" }),
    ],
    [],
  )
  assert.equal(lookup.search("Brass Lighter").hits[0].resourceId, "card:gift")
})

test("Long Han queries favor a rare name over repeated background words within the visible pool", () => {
  const resources = [
    r("card:port", "过去，过去，还是过去。", { title: "旧港" }),
    r("card:road", "过去这里有一条小路。", { title: "遗迹" }),
    r("card:crew", "拉毗曾在这里服役。", { title: "船员" }),
    r("card:secret", "拉毗的过去", { title: "密档" }),
  ]
  const lookup = contextLookup(resources, [], new Set(["card:port", "card:road", "card:crew"]))
  assert.equal(lookup.search("拉毗的过去").hits[0].resourceId, "card:crew")
})

test("The old version actually in the request is superseded, not mistaken for the current one", async () => {
  // The old version actually in the request is superseded, not mistaken for the current one.
  {
    const old = r("card:e_li", "李鹤 青城弃徒 警惕")
    const next = r(old.resourceId, "李鹤 青城弃徒 盟友")
    const lookup = contextLookup([next, r("card:p1", "福记面馆 西栅街面")], [freeze(old)])
    assert.equal(lookup.search("李鹤 盟友").hits[0].supersedes, old.revision)
    const got = lookup.read([old.resourceId])
    assert.equal(got.ok, true)
    assert.equal(lookup.delivered[0].superseded, old.revision)
    assert.match(lookup.delivered[0].text, /青城弃徒/)
    assert.equal(lookup.search("李鹤").matched, 0)
    assert.equal(lookup.search("福记面馆 西栅街面").matched, 1)
    lookup.read([old.resourceId])
    assert.equal(lookup.delivered.length, 1)
  }
  // Residency depends on the request's injected snapshots, not just logical identity or history.
  {
    const snapshots = [
      r("card:permanent", "P", { residency: "permanent" }),
      r("card:window", "W"),
      r("card:turn", "T", { residency: "turn" }),
    ]
    const path = [{ deliveries: snapshots.map((s) => freeze(s)) }, { deliveries: [] }]
    assert.deepEqual(
      residentOn(path, 0).map((r) => r.text),
      ["P", "W"],
    )
    assert.deepEqual(
      residentOn(path, 1).map((r) => r.text),
      ["P"],
    )
    assert.equal(contextLookup(snapshots, []).readable().length, 3)

    // A newer delivery that later expires (window -> turn, or permanent -> window folded out) must not resurrect
    // the older superseded snapshot from an earlier turn.
    const w1 = freeze(r("pack:style/tone", "v1", { source: "pack", residency: "window" }))
    const t2 = freeze(r("pack:style/tone", "v2", { source: "pack", residency: "turn" }), w1)
    assert.deepEqual(residentOn([{ deliveries: [w1] }, { deliveries: [t2] }], 0), [])

    const p1 = freeze(r("pack:style/rule", "v1", { source: "pack", residency: "permanent" }))
    const w2 = freeze(r("pack:style/rule", "v2", { source: "pack", residency: "window" }), p1)
    assert.deepEqual(
      residentOn([{ deliveries: [p1] }, { deliveries: [w2] }], 1).map((s) => s.text),
      ["v2"],
    )
    assert.deepEqual(residentOn([{ deliveries: [p1] }, { deliveries: [w2] }], 2), [])
  }
  // Ensemble ranking (#160): the named entry beats nine earlier entries that mention the name once in their body; the
  // segmenter splits 茉璃 into single characters, which other ids share.
  {
    const e = (id: string, title: string, text: string) => r(id, text, { source: "card", title })
    const cast = [
      "璃港守卫",
      "雾璃商人",
      "老船长",
      "灯塔看守",
      "渔村医师",
      "盐田工头",
      "港口书记",
      "夜市琴师",
      "璃窑匠人",
    ]
    const ensemble = [
      ...cast.map((n, i) => e(`card:${n}`, `${n}，港口人物`, `${n}在港口生活了${i + 3}年。与茉璃有过一面之缘。`)),
      e("card:灯塔", "灯塔，港口北端的旧塔", "灯塔立在北礁上，雾夜里由看守点灯。"),
      // The name in a title and thrice in the body still ranks below the entry the id names.
      e("card:港口编年", "茉璃上岸的那一年", "茉璃上岸那年港口结冰。人们说茉璃来自北方。茉璃自己不记得。"),
      e("card:茉璃", "茉璃，失忆的女航海士", "茉璃被冲上岸时什么都不记得。她的过去藏在一本湿透的航海日志里。"),
      e("card:初航_茉璃", "茉璃绕过灯塔的初航", "那年冬天，她独自驾船绕过灯塔，再没按原路回来。"),
    ]
    const ids = (q: string) =>
      contextLookup(ensemble, [])
        .search(q)
        .hits.map((h) => h.resourceId)
    assert.equal(ids("茉璃")[0], "card:茉璃")
    assert.equal(ids("茉璃").length, 8)
    // Both words in the anchor, then one word in the anchor and the id, then anchor-only, then body-only mentions.
    const two = ids("茉璃 灯塔")
    assert.equal(two[0], "card:初航_茉璃")
    assert.deepEqual(new Set(two.slice(1, 4)), new Set(["card:灯塔看守", "card:灯塔", "card:茉璃"]))
    assert.equal(ids("茉璃的过去")[0], "card:茉璃")
    assert.deepEqual(ids("潜艇 xyz"), [])
  }
  // Sections: an entry's appendices, read on demand; the face's snapshot never lists them.
  {
    const mira = {
      id: "mira",
      layers: ["Mira keeps the lighthouse. She is tall."],
      sections: [
        { id: "kin", text: "Mira's kin live inland. Two brothers." },
        { id: "past", text: "Mira's years at sea. She sailed the Gray Reach for ten years." },
      ],
    }
    const harbor = {
      id: "harbor",
      title: "The Gray Reach harbor.",
      layers: ["The Gray Reach harbor. Boats come in at dusk."],
    }
    const resources = [mira, harbor].flatMap((e) => [loreResource(e, 1), ...sectionResources(e, 1)])
    const [kin, past] = sectionResources(mira, 1)
    assert.equal(past.resourceId, "card:mira#past")
    assert.deepEqual(
      [past.access, past.activation, past.disclosures],
      [{ model: true, player: false }, "on_demand", []],
    )
    assert.deepEqual(loreResource(mira, 1), loreResource({ id: mira.id, layers: mira.layers }, 1)) // the face is today's, byte for byte
    // reading the face: the snapshot has no section text, the tool result lists the sections
    {
      const l = contextLookup(resources, [])
      const got = l.read(["card:mira"])
      assert.ok(!JSON.stringify(l.delivered).includes("Gray Reach") && !JSON.stringify(l.delivered).includes("#kin"))
      assert.deepEqual((got as { value: { sections?: unknown }[] }).value[0].sections, [
        { resourceId: kin.resourceId, title: kin.title },
        { resourceId: past.resourceId, title: past.title },
      ])
      // the face resident, a section unread: still searchable, flagged resident, sections listed with the hit one first
      const { hits } = l.search("reach")
      assert.deepEqual(
        hits.map((h) => h.resourceId),
        ["card:harbor", "card:mira"], // the anchor hit ranks above the section-body hit
      )
      assert.equal(hits[1].resident, true)
      assert.deepEqual(l.search("tall"), { hits: [], matched: 0, truncated: false }) // a word only the resident face holds is nothing left to read
      assert.deepEqual(
        hits[1].sections!.map((x) => x.resourceId),
        ["card:mira#past", "card:mira#kin"],
      )
      assert.deepEqual(
        l.told(l.delivered[0]).sections.map((s) => s.resourceId),
        ["card:mira#kin", "card:mira#past"],
      )
      l.read(["card:mira#kin", "card:mira#past"])
      assert.deepEqual(
        l.delivered.map((d) => d.resourceId),
        ["card:mira", "card:mira#kin", "card:mira#past"],
      )
      // every section resident: the entry leaves search, readable() holds only the other entry, the told line is bare
      assert.deepEqual(l.told(l.delivered[0]), { ...l.delivered[0], sections: [] })
      assert.deepEqual(
        l.readable().map((r) => r.resourceId),
        ["card:harbor"],
      )
      assert.equal(l.search("mira").matched, 0)
    }
    // reading a section alone brings its face along, ahead of it, within the 8-per-call cap
    {
      const l = contextLookup(resources, [])
      l.read(["card:mira#past"])
      assert.deepEqual(
        l.delivered.map((d) => d.resourceId),
        ["card:mira", "card:mira#past"],
      )
      const face = contextLookup(resources, [freeze(resources[0])])
      face.read(["card:mira#past"])
      assert.deepEqual(
        face.delivered.map((d) => d.resourceId),
        ["card:mira#past"],
      )
      const many = Array.from({ length: 5 }, (_, i) => ({
        id: `e${i}`,
        layers: [`E${i}.`],
        sections: [{ id: "s", text: "S." }],
      }))
      const capped = contextLookup(
        many.flatMap((e) => [loreResource(e, 1), ...sectionResources(e, 1)]),
        [],
      )
      const out = capped.read(many.map((e) => `card:${e.id}#s`))
      assert.equal((out as { code?: string }).code, "too_many_refs")
      assert.equal(capped.delivered.length, 0)
    }
  }
})

// Session: a locked entry's sections are neither readable nor searchable; turn 2's lookup reads the section directory
// under the resident face, narrate never sees it.
test("Session: a locked entry's sections are neither readable nor searchable", async () => {
  const f = fixture(
    [
      {
        ...lore("mira", "Mira keeps the lighthouse."),
        sections: [{ id: "past", text: "Mira's years at sea. She sailed the Gray Reach." }],
      },
      { ...lore("vault", "The vault."), unlock: { any: [] }, sections: [{ id: "deep", text: "VAULT SECRET." }] },
    ],
    (_, n) =>
      n === 0
        ? runCode('return await host.lore.read(["card:vault#deep"])')
        : n === 1
          ? runCode('return await host.lore.search("vault secret")')
          : n === 2
            ? deliver(["card:mira"])
            : deliver([]),
    undefined,
    "opening",
    true,
  )
  const t1 = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "who keeps the light" } }))
  assert.ok(JSON.stringify(f.lookup[1].prompt).includes("unavailable"))
  assert.ok(!JSON.stringify(f.lookup).includes("VAULT SECRET"))
  assert.ok(!JSON.stringify(f.lookup[2].prompt.at(-1)).includes("card:vault"))
  assert.deepEqual(
    t1.deliveries.map((d) => d.resourceId),
    ["card:mira"],
  )
  await f.go(f.S.perform({ kind: "advance", parent: t1.id, input: { text: "tell me about her past" } }))
  assert.equal(f.lookup.length, 4)
  assert.ok(JSON.stringify(f.lookup[3].prompt).includes("Sections: card:mira#past"))
  const narrated = f.calls.filter((c) => c.phase === "narrate").map((c) => JSON.stringify(c.msgs))
  assert.equal(narrated.length, 2)
  assert.ok(narrated[1].includes("Mira keeps the lighthouse") && !narrated.some((m) => m.includes("#past")))
})

// A single decision batch evaluates the unread parent and sections before either is delivered.
test("Native lookup continues into sections during the same turn", async () => {
  const mira = {
    ...lore("mira", "Mira keeps the lighthouse."),
    sections: [{ id: "past", title: "Mira's years at sea.", text: "Mira's years at sea." }],
  }
  const sent: { state: string; questions: string[] }[] = []
  const decision = fakeDecision((c) => {
    const questions = Object.values(c.questions).map((q) => q.instructions)
    assert.ok(typeof c.state === "string")
    sent.push({ state: c.state, questions })
    // Lookup selects the catalog units about Mira.
    return Object.fromEntries(
      Object.keys(c.questions).map((k, i) => [
        k,
        { type: "boolean", probability: questions[i].includes("Mira") ? 0.9 : 0.1 },
      ]),
    )
  })
  const scene = `开场。\n\n${"钟声从教堂传来。".repeat(200)}\n\n落幕。`
  const f = fixture(
    [...entries, mira],
    () => deliver(["card:mira#past"]),
    () => decision,
    scene,
  )
  const t = await f.go(
    f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "her years at sea", note: "slow down" } }),
  )
  assert.equal(f.lookup.length, 0)
  assert.deepEqual(
    t.deliveries.map((d) => d.resourceId),
    ["card:mira", "card:mira#past"],
  )
  assert.deepEqual(t.read, [{ id: "mira", layer: 1 }])
  assert.equal(sent.length, 1)
  // The scene supplies referents for the current input, including ordinary catalog entries.
  for (const text of ["her years at sea", "slow down"]) assert.ok(sent[0].state.includes(text))
  assert.ok(sent[0].state.includes("<scene>") && sent[0].state.includes("钟声从教堂传来"))
  assert.ok(sent[0].questions.some((q) => q.includes("Mira keeps the lighthouse.")))
  assert.ok(sent[0].questions.some((q) => q.includes("Mira's years at sea.")))
  const row = f.calls.find((c) => c.via === "decision")!
  assert.equal(row.phase, "lookup")
  const out = row.out as { lines: { label: string; read?: true }[]; verdict: string; delivered: string[] }
  assert.equal(out.verdict, "pass")
  assert.equal(out.lines.length, 6)
  assert.deepEqual(out.delivered, ["Mira keeps the lighthouse.", "Mira keeps the lighthouse. › Mira's years at sea."])
  assert.deepEqual(
    out.lines.filter((l) => l.read).map((l) => l.label),
    ["Mira keeps the lighthouse.", "Mira keeps the lighthouse. › Mira's years at sea."],
  )
  const t2 = await f.go(f.S.perform({ kind: "advance", parent: t.id, input: { text: "her years at sea" } }))
  assert.equal(f.lookup.length, 0)
  assert.ok(!t2.deliveries.some((d) => d.resourceId === "card:mira#past"))
})

test("Invocation-only input gives the fast decision the same context as slow lookup", async () => {
  const states: unknown[] = []
  const decision = fakeDecision(({ state, questions }) => {
    states.push(state)
    return Object.fromEntries(
      Object.keys(questions).map((key) => [key, { type: "boolean" as const, probability: 0.05 }]),
    )
  })
  const f = fixture(
    [
      { ...lore("invoked", "The invoked entry records the ferry toll."), access: { model: true, player: true } },
      lore("other", "Another entry."),
    ],
    () => done,
    () => decision,
  )

  const turn = await f.go(
    f.S.perform({
      kind: "advance",
      parent: f.g.id,
      input: { text: "", invoke: [ResourceId.make("card:invoked")] },
    }),
  )

  assert.equal(states.length, 1)
  const state = JSON.stringify(states[0])
  assert.match(state, /<input>/)
  assert.match(state, /Continue\./)
  assert.match(state, /<\/input>/)
  assert.match(state, /<recalled_context>/)
  assert.match(state, /The invoked entry records the ferry toll\./)
  assert.match(state, /<\/recalled_context>/)
  assert.ok(turn.deliveries.some((item) => item.resourceId === "card:invoked"))
  assert.equal(f.lookup.length, 0)
})

test("Unlabeled faces and sections still use a single Decision pass, with authored evidence for the question", async () => {
  for (const section of [false, true]) {
    const body = "Dock coordinates. " + "A".repeat(300)
    const ref = section ? "card:atlas#s" : "card:atlas"
    const entry = section
      ? {
          id: "atlas",
          title: "Atlas",
          activation: "always" as const,
          text: "Directory.",
          sections: [{ id: "s", text: body }],
        }
      : { id: "atlas", text: body }
    const seen: string[] = []
    const decision = fakeDecision((c) => {
      seen.push(c.questions.u0.instructions)
      return { u0: { type: "boolean", probability: 0.98 } }
    })
    const f = fixture(
      [entry],
      () => done,
      () => decision,
    )
    const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "dock" } }))
    assert.equal(seen.length, 1)
    assert.ok(seen[0].includes(body.slice(0, 120)))
    assert.equal(f.lookup.length, 0)
    assert.deepEqual(
      t.deliveries.map((r) => [r.resourceId, r.title, r.text]),
      [[ref, "", body]],
    )
  }
})

// A failed decision call: the LLM loop runs, the whole catalog in its first request, and nothing was delivered early.
test("A failed decision call: the LLM loop runs, the whole catalog in its first request", async () => {
  const boom = fakeDecision(() => {
    throw new Error("upstream down")
  })
  const f = fixture(
    entries,
    () => deliver(["card:c"]),
    () => boom,
  )
  const t = await f.go(f.S.perform({ kind: "advance", parent: f.g.id, input: { text: "find" } }))
  assert.equal((f.calls.find((c) => c.via)!.out as { error: string }).error, "upstream down")
  const first = JSON.stringify(f.lookup[0].prompt)
  assert.ok(first.includes("Available (4, complete):\\ncard:a | A points to card:b.\\ncard:b"))
  assert.deepEqual(
    t.deliveries.map((d) => d.resourceId),
    ["card:c"],
  )
})

test("PackEntry Skill front matter (`title` / `summary`) & `sections` modes (#245)", async () => {
  const packs = [
    {
      id: "craft/cinema",
      title: "电影化场景调度",
      summary: "当对白存在潜台词博弈、视线交锋或留白张力时读取",
      text: "第一句不作为标题切分。用动作停顿替代心理直白解释。",
      sections: [
        { id: "subtext", title: "潜台词与停顿", text: "借器物传递未说出口的态度。" },
        { id: "blocking", text: "空间距离决定人物压迫感。" },
      ],
    },
    {
      id: "craft/bare",
      text: "一段没有显式标题和摘要的正文。第二句。",
    },
    {
      id: "craft/outline",
      title: "叙事节奏总纲",
      summary: "全篇节奏控制核心原则",
      text: "总纲常驻：先立感官锚点，再推进冲突。",
      activation: "always" as const,
      sections: [
        { id: "climax", title: "高潮收束技法", text: "高潮处缩短句长，留出呼吸余地。" },
        { id: "transition", title: "转场切镜", text: "切镜直接落入下一幕动作。" },
      ],
    },
    {
      id: "craft/manual",
      title: "黑色幽默小剧场",
      summary: "仅玩家主动点名触发的荒诞旁白模板",
      text: "手动模板正文。",
      access: { model: false, player: true },
      residency: "turn" as const,
      sections: [{ id: "extra", title: "隐藏附录", text: "不应进入模型检索。" }],
    },
  ]
  const context: Parameters<typeof resourcesAt>[0] = {
    lore: makeLore([]),
    state: { state: {}, lore: {} },
    seen: [],
    packs,
  }
  const res = resourcesAt(context)
  assert.deepEqual(resourcesAt({ ...context, packs: packs.map((e) => ({ ...e, tag: "length" })) }), res)
  const byId = new Map(res.map((x) => [x.resourceId, x]))
  // Catalog metadata comes from the author.
  assert.equal(byId.get(ResourceId.make("pack:craft/cinema"))!.title, "电影化场景调度")
  assert.equal(
    byId.get(ResourceId.make("pack:craft/cinema"))!.summary,
    "当对白存在潜台词博弈、视线交锋或留白张力时读取",
  )
  assert.equal(byId.get(ResourceId.make("pack:craft/bare"))!.title, "")
  assert.equal(byId.get(ResourceId.make("pack:craft/bare"))!.summary, undefined)
  assert.equal(byId.get(ResourceId.make("pack:craft/cinema#subtext"))!.title, "潜台词与停顿")
  assert.equal(byId.get(ResourceId.make("pack:craft/cinema#blocking"))!.title, "")

  // The player catalog lists parents and preserves missing labels as empty strings.
  const playerItems = res.filter((x) => x.access.player).map(catalogEntry)
  assert.deepEqual(
    playerItems.map((x) => [x.resourceId, x.title, x.summary]),
    [
      ["pack:craft/cinema", "电影化场景调度", "当对白存在潜台词博弈、视线交锋或留白张力时读取"],
      ["pack:craft/bare", "", undefined],
      ["pack:craft/manual", "黑色幽默小剧场", "仅玩家主动点名触发的荒诞旁白模板"],
    ],
  )

  // Always-on main entry (`craft/outline`) is pre-injected; its sections remain on-demand in lookup (`resident: sections only`).
  // Manual-only entry (`craft/manual`) and its sections are completely invisible to model lookup.
  const l = contextLookup(res, [])
  assert.deepEqual(
    l.readable().map((x) => x.resourceId),
    ["pack:craft/cinema", "pack:craft/bare", "pack:craft/outline"],
  )
  const block = catalogBlock(l.catalog("", "direct"))
  assert.ok(block.includes("pack:craft/cinema | 电影化场景调度 — 当对白存在潜台词博弈、视线交锋或留白张力时读取"))
  assert.ok(block.split("\n").includes("pack:craft/bare"))
  assert.ok(
    block.includes(
      "pack:craft/outline | 叙事节奏总纲 — 全篇节奏控制核心原则 (resident: sections only)\n  pack:craft/outline#climax | 叙事节奏总纲 › 高潮收束技法\n  pack:craft/outline#transition | 叙事节奏总纲 › 转场切镜",
    ),
  )
  assert.ok(!block.includes("craft/manual"))
  const manual = res.find((r) => r.resourceId === "pack:craft/manual")!
  const child = res.find((r) => r.of === manual.resourceId)!
  assert.equal(l.read([child.resourceId]).ok, false)
  const invoked = contextLookup(res, [freeze(manual)])
  assert.ok(invoked.read([child.resourceId]).ok)
  assert.deepEqual(
    invoked.delivered.map((r) => r.resourceId),
    [child.resourceId],
  )

  // `summary` participates in anchor search ranking; section `title` participates in section hit ordering
  const sumHit = l.search("视线交锋").hits
  assert.equal(sumHit[0]?.resourceId, "pack:craft/cinema")
  assert.equal(sumHit[0]?.summary, "当对白存在潜台词博弈、视线交锋或留白张力时读取")
  const secTitleHit = l.search("转场切镜").hits
  assert.equal(secTitleHit[0]?.resourceId, "pack:craft/outline")
  assert.equal(secTitleHit[0]?.resident, true)
  assert.deepEqual(
    secTitleHit[0]?.sections?.map((s) => s.resourceId),
    ["pack:craft/outline#transition", "pack:craft/outline#climax"],
  )

  // Decision model `buildLookupQuestions` receives `title — summary` for unread faces, and unread section titles for resident outline
  const input = { text: "两人隔桌对视，谁都没先开口" }
  const q = buildLookupQuestions({ scene: "", input, hasInput: true, units: l.retrievalUnits() })
  assert.ok(!("skipped" in q))
  assert.deepEqual(
    q.asked.map((a) => a.resourceId),
    [
      "pack:craft/cinema",
      "pack:craft/cinema#subtext",
      "pack:craft/cinema#blocking",
      "pack:craft/bare",
      "pack:craft/outline#climax",
      "pack:craft/outline#transition",
    ],
  )
  assert.ok(q.questions.u0.instructions.includes("摘要：当对白存在潜台词博弈、视线交锋或留白张力时读取"))
  assert.ok(q.questions.u3.instructions.includes(packs[1].text))
  assert.ok(q.questions.u4.instructions.includes("高潮收束技法"))

  // Empty-body section containers: `always` and `auto` expose unread sections immediately without delivering an empty face;
  // `manual` stays invisible until `/` invoked, then unlocks its sections.
  const containers = resourcesAt({
    lore: makeLore([{ id: "index", layers: [""], unlock: () => 1, sections: [{ id: "map", text: "Harbor map." }] }]),
    state: { state: {}, lore: {} },
    seen: [],
    packs: [
      {
        id: "dir/always-dir",
        title: "常驻目录",
        text: "",
        activation: "always" as const,
        sections: [{ id: "s1", title: "分节甲", text: "常驻分节正文。" }],
      },
      {
        id: "dir/auto-dir",
        title: "按需目录",
        text: "   ",
        sections: [{ id: "s2", title: "分节乙", text: "按需分节正文。" }],
      },
      {
        id: "dir/manual-dir",
        title: "手动目录",
        text: "",
        access: { model: false, player: true },
        sections: [{ id: "s3", title: "分节丙", text: "手动分节正文。" }],
      },
    ],
  })
  const dirLookup = contextLookup(containers, [])
  assert.deepEqual(
    dirLookup.units().map((u) => [u.resourceId, u.resident, u.sections?.map((s) => s.resourceId)]),
    [
      ["card:index", true, ["card:index#map"]],
      ["pack:dir/always-dir", true, ["pack:dir/always-dir#s1"]],
      ["pack:dir/auto-dir", true, ["pack:dir/auto-dir#s2"]],
    ],
  )
  const autoSecRead = dirLookup.read(["card:index#map", "pack:dir/auto-dir#s2"])
  assert.equal(autoSecRead.ok, true)
  assert.deepEqual(
    dirLookup.delivered.map((d) => d.resourceId),
    ["card:index#map", "pack:dir/auto-dir#s2"],
  )
  const manualDir = containers.find((r) => r.resourceId === "pack:dir/manual-dir")!
  const manualInvoked = contextLookup(containers, [freeze(manualDir)])
  assert.ok(manualInvoked.units().some((u) => u.resourceId === "pack:dir/manual-dir" && u.resident))

  // Change the position of entries already read on this branch: new turns use live text once,
  // while rewording the first turn still uses the two bodies it actually read.
  let mounted: readonly PackEntry[] = packs.map((e) => ({ ...e, id: e.id.slice("craft/".length) }))
  let refs: string[] = []
  const requests: { phase: string; text: string }[] = []
  const S = makeSession({
    card: { ...chat, pipeline: { lookup: "agent" } },
    rows: () => ({
      pack: { id: PackId.make("craft"), name: "Craft", entries: mounted },
    }),
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) =>
      fake((o) => {
        requests.push({ phase, text: JSON.stringify(o.prompt) })
        const doc = readStage(o)
        if (phase === "lookup" && refs.length) {
          const ids = refs.splice(0)
          return deliver(ids)
        }
        return defaultAnswer(doc)
      }),
  })
  refs = ["pack:craft/cinema", "pack:craft/bare"]
  const first = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: null, input: { text: "高潮对峙" } })),
  )
  const oldHead = packs[0].text
  const oldTail = packs[1].text
  mounted = mounted.map((e) =>
    e.id === "cinema"
      ? { ...e, text: "New head.", activation: "always" }
      : e.id === "bare"
        ? { ...e, text: "New tail.", activation: "always", at: "tail" }
        : e,
  )
  requests.length = 0
  refs = ["pack:craft/cinema#subtext"]
  const second = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: first.id, input: { text: "继续试探" } })),
  )
  assert.deepEqual(
    second.deliveries.map((d) => d.resourceId),
    ["pack:craft/cinema#subtext"],
  )
  for (const phase of ["lookup", "narrate"]) {
    const doc = requests.find((r) => r.phase === phase)!.text
    assert.ok(!doc.includes(oldHead) && !doc.includes(oldTail), phase)
    assert.equal(doc.split("New head.").length - 1, 1, phase)
    assert.equal(doc.split("New tail.").length - 1, phase === "narrate" ? 1 : 0, phase)
  }
  requests.length = 0
  const replayed = await Effect.runPromise(outcome(S.perform({ kind: "reword", node: first.id })))
  assert.deepEqual(replayed.deliveries, first.deliveries)
  const replayDoc = requests.find((r) => r.phase === "narrate")!.text
  for (const body of [oldHead, oldTail]) assert.equal(replayDoc.split(body).length - 1, 1)
  assert.doesNotMatch(replayDoc, /New head|New tail/)
})
