import { test } from "vite-plus/test"
import { CardId, HatId, NodeId, PackId, ProductId, ResourceId, StoryId } from "../src/ids.ts"
// Verification for Prompt Tree assembly: spans, omitted items, shared path parity with `makeSession`,
// wire/prefill conversion, multi-state resource lifecycle, and card/story facet simulations.
import assert from "node:assert/strict"
import { Effect, Stream } from "effect"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { fake, type FakeCall } from "@effect-tavern/provider/src/fake.ts"
import type { Card } from "../src/card.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import type { Hat } from "../src/fragment.ts"
import type { Rows } from "../src/layer.ts"
import { prepareHat } from "../src/capabilities/prompt-parts.ts"
import { previewNarrate, type PreviewNarrateResult } from "../src/preview.ts"
import { personaUnder } from "../src/preview-under.ts"
import { makeSession, type Event } from "../src/session.ts"
import { windowBudget } from "../src/budget.ts"
import * as Log from "../src/log.ts"

// A result at the facet its input named.
const as = <F extends PreviewNarrateResult["facet"]>(facet: F, res: PreviewNarrateResult) => {
  assert.equal(res.facet, facet)
  return res as Extract<PreviewNarrateResult, { facet: F }>
}

// The SDK wraps user/assistant strings in text parts. Compare the transmitted part types and cache options too.
const assertSdkPrompt = (prompt: FakeCall["prompt"], messages: readonly Message[]) => {
  const expected = messages.map(({ role, content, providerOptions }) => ({
    role,
    content: role !== "system" && typeof content === "string" ? [{ type: "text", text: content }] : content,
    providerOptions,
  }))
  assert.deepEqual(JSON.parse(JSON.stringify(prompt)), JSON.parse(JSON.stringify(expected)))
}

// 1. Spans match content slices verbatim & omitted records explain yields, overrides, mutes, holes, and when=false
test("Spans match content slices verbatim & omitted records explain yields, overrides, mutes, holes, and when=false", () => {
  const card: Card = {
    id: CardId.make("trace-card"),
    title: "Trace Test",

    fiction: [
      {
        id: "fic-on",
        label: "Active",
        text: "The bell rings for {{user}}.",
        when: { path: "hp", op: "gte", value: 2 },
      },
      { id: "fic-off", label: "Dim", text: "Hidden below 5.", when: { path: "hp", op: "gte", value: 5 } },
      { id: "fic-muted", label: "Muted", text: "Muted by flag", enabled: false },
    ],
    greetings: [{ text: "Welcome {{user}}." }],
    lore: [
      {
        id: "harbor",
        layers: ["Harbor lore hook. Hi {{user}}.", "Secret for {{char}}."],
        sections: [{ id: "dock", text: "Dock section for {{user}}." }],
        unlock: { all: [] },
        offer: {
          all: [
            { path: "hp", op: "gte", value: 3 },
            { path: "lore.harbor.shown", is: 1 },
          ],
        },
        access: { model: true, player: false },
      },
      {
        id: "player-item",
        layers: ["Player-facing card item. Full text."],
        unlock: { all: [] },
        offer: { all: [] },
        access: { model: true, player: true },
      },
      { activation: "always" as const, id: "setting", text: "Cold harbor for {{char}}." },
      { activation: "always" as const, id: "voice", text: "Card voice line" },
      { activation: "always" as const, id: "style", text: "" },
    ],
    guard: [],
    state: {
      schema: {
        type: "object",
        properties: { hp: { type: "integer", minimum: 0, maximum: 10, "x-label": "HP" } },
        required: ["hp"],
      },
      initial: { hp: 3 },
    },
    names: { char: "Marin" },
  }

  const rows: Rows = {
    pack: {
      id: PackId.make("pack-a"),
      name: "Pack A",

      entries: [
        { activation: "always" as const, id: "disabled-frag", enabled: false, text: "Off local fragment" },
        { id: "world-note", text: "Pack note for {{user}}." },
        { id: "missing", text: "{{unnamed}}" },
        { activation: "always" as const, id: "setting", text: "Pack override setting" },
        { activation: "always" as const, id: "extra-tail", at: "tail", text: "Pack tail with {{missingHole}}" },
      ],
      theaters: [{ id: ProductId.make("scrap"), text: "Write to {{char}}.", on: true }],
    },
    persona: { id: "p-1", name: " Alex ", text: "A sailor with {{char}}.", yields: false },
  }

  const hat: Hat = {
    id: HatId.make("hat-1"),
    name: "Prefill Hat",
    narrate: {
      head: [
        { role: "system", text: "" },
        { role: "user", text: "Hello {{char}} & {{user}}" },
        { role: "system", text: "Unfilled {{nobody}}" },
      ],
      tail: [{ role: "assistant", text: "Story continues:" }],
    },
  }

  // Test Anthropic with prefill=false: detects wireError AND preserves full messages + wired roles
  const res = as(
    "card",
    previewNarrate({
      card,
      rows,
      hat,
      connection: { format: "anthropic", prefill: false, reasoningBack: false, cache: "1h", modelId: "claude-test" },
      facet: "card",
      input: { text: "Look around" },
      assumedReads: ["card:missing", "card:harbor#dock", "pack:pack-a/world-note"],
    }),
  )

  assert.ok(res.messages.some((m) => JSON.stringify(m.content).includes("Pack tail with {{missingHole}}")))
  assert.ok(res.omitted.some((o) => o.id === "disabled-frag" && o.reason === "disabled"))

  assert.equal(res.wireError?.code, "prefill_disallowed")
  assert.equal(res.wireError?.messageIndex, res.messages.length - 1)
  assert.equal(res.wireError?.source?.hatSlot, "tail")
  assert.equal(res.wireError?.source?.hatIndex, 0)
  assert.equal(res.wireError?.source?.rawText, undefined)

  assert.deepEqual(
    res.upstream.lookup.rejectedReads.map((r) => r.resourceId),
    ["card:missing"],
  )
  assert.ok(!res.omitted.some((o) => o.category === "entry" && o.id === "pack-a/missing"))
  const spans = res.traces.flatMap((t) => t.spans)
  assert.equal(
    spans.find((s) => s.source.resourceId === "pack:pack-a/world-note")?.source.rawText,
    "Pack note for {{user}}.",
  )
  assert.equal(
    spans.find((s) => s.source.resourceId === "card:harbor#dock")?.source.rawText,
    "Dock section for {{user}}.",
  )
  assert.equal(
    spans.find((s) => s.source.resourceId === "card:harbor")?.source.rawText,
    "Harbor lore hook. Hi {{user}}.\n\nSecret for {{char}}.",
  )
  assert.ok(!res.messages.some((m) => JSON.stringify(m.content).includes("Write to ")))
  // Offsets address the rendered message, even when substitution changes its length.
  for (const tr of res.traces) {
    const { content } = res.messages[tr.index]
    if (typeof content === "string")
      for (const span of tr.spans) assert.ok(span.start >= 0 && span.start < span.end && span.end <= content.length)
  }
  const excerpt = (span: (typeof spans)[number]) => {
    const trace = res.traces.find((tr) => tr.spans.includes(span))!
    const { content } = res.messages[trace.index]
    assert.ok(typeof content === "string")
    return content.slice(span.start, span.end)
  }
  assert.deepEqual(
    spans.filter((s) => s.kind === "persona").map((s) => [s.source.path, excerpt(s), s.source.rawText]),
    [
      ["persona.name", "Alex", " Alex "],
      ["persona.text", "A sailor with Marin.", "A sailor with {{char}}."],
    ],
  )
  const fiction = spans.find((s) => s.kind === "fiction" && s.source.fragmentId === "fic-on")!
  assert.equal(excerpt(fiction), "The bell rings for Alex.")
  assert.equal(fiction.source.whenResult, true)
  assert.equal(fiction.source.whenDetails?.[0]?.actual, 3)
  const head = spans.find((s) => s.kind === "hat" && s.source.hatSlot === "head" && s.source.hatIndex === 1)!
  assert.equal(head.source.hatIndex, 1)
  assert.equal(excerpt(head), "Hello Marin & Alex")

  // Hat omitted records track exact original indices
  assert.ok(res.omitted.some((o) => o.category === "hat" && o.source.hatIndex === 0 && o.reason === "empty_text"))
  assert.ok(res.messages.some((m) => JSON.stringify(m.content).includes("Unfilled {{nobody}}")))

  // Fiction when=false and disabled recorded cleanly with condition actuals
  const ficOff = res.omitted.find((o) => o.category === "fiction" && o.id === "fic-off")
  assert.ok(ficOff)
  assert.equal(ficOff.reason, "when_false")
  assert.equal(ficOff.source.whenResult, false)
  assert.equal(ficOff.source.whenDetails?.[0]?.actual, 3)
  assert.ok(res.omitted.some((o) => o.category === "fiction" && o.id === "fic-muted" && o.reason === "disabled"))

  // Section read in sandbox auto-pulled parent face AND left nothing unread
  const harborView = res.resources.find((r) => r.resourceId === "card:harbor")!
  assert.equal(harborView.residencyStatus, "delivered_this_turn")
  assert.equal(harborView.offerGate?.passed, true)
  assert.equal(harborView.windowOpen, true)
  assert.equal(harborView.windowNextLayer, 2)
  assert.equal(harborView.sections[0]?.deliveredThisTurn, true)

  // Verify trying to model-read a player-only or non-existent entry records rejectedRead
  const badRead = as(
    "card",
    previewNarrate({
      card: {
        ...card,
        lore: [
          {
            id: "player-only",
            layers: ["Only player can pick."],
            unlock: { all: [] },
            offer: { all: [] },
            access: { model: false, player: true },
          },
        ],
      },
      rows,
      connection: { format: "openai-compatible", prefill: true, reasoningBack: true },
      facet: "card",
      input: { text: "Ask." },
      assumedReads: ["card:player-only"],
    }),
  )
  assert.equal(badRead.upstream.lookup.rejectedReads.length, 1)
  assert.ok(badRead.diagnostics.some((d) => d.code === "invalid_read"))

  // One failed selection and a ninth valid selection still leave all nine readable entries delivered.
  const entries = Array.from({ length: 9 }, (_, i) => ({
    id: `entry-${i}`,
    layers: ["Plain."],
    unlock: { all: [] },
    offer: { any: [] },
  }))
  const ids = entries.map((e) => `card:${e.id}`)
  const multiple = as(
    "card",
    previewNarrate({
      card: { ...card, lore: entries },
      rows: {},
      facet: "card",
      connection: res.connection,
      input: { text: "Ask." },
      assumedReads: ["card:missing", ...ids],
    }),
  )
  assert.deepEqual(multiple.upstream.lookup.assumedReads, ids)
  assert.deepEqual(
    multiple.upstream.lookup.rejectedReads.map((r) => r.resourceId),
    ["card:missing"],
  )
  assert.ok(multiple.resources.every((r) => r.simulatedRead && r.residencyStatus === "delivered_this_turn"))
  assert.ok(
    multiple.traces
      .flatMap((t) => t.spans)
      .filter((s) => s.kind === "context")
      .every((s) => s.source.rawText === undefined),
  )
})

test("Exact SDK message parity: makeSession live `narrate` vs previewNarrate + wire() across formats!", async () => {
  // 3. Exact SDK message parity: makeSession live `narrate` vs previewNarrate + wire() across formats!
  for (const format of ["anthropic", "gemini", "openai-compatible"] as const) {
    const card: Card = {
      id: CardId.make(`parity-${format}`),
      title: "Parity",

      persona: { name: "Reader", text: "Sailor of {{char}}" },
      fiction: [{ id: "f1", text: "Waves hit the hull." }],
      greetings: [{ text: "The mast creaks for {{user}}." }],
      lore: [
        {
          id: "secret-map",
          layers: ["Map leads north. First section.", "Hidden island coordinates."],
          sections: [{ id: "compass", text: "Compass note. Needle shakes." }],
          unlock: { all: [] },
          offer: { any: [] },
          access: { model: true, player: false },
        },
        {
          id: "player-badge",
          layers: ["Captain's badge hook. Brass badge."],
          unlock: { all: [] },
          offer: { all: [] },
          access: { model: false, player: true },
        },
        { activation: "always" as const, id: "setting", text: "Stormy deck" },
        { activation: "always" as const, id: "voice", text: "Terse nautical tone" },
      ],
      guard: [],
      names: { char: "Pi" },
    }
    const hat: Hat = {
      id: HatId.make("h-parity"),
      name: "H",
      narrate: {
        head: [
          { role: "system", text: "Hat sys for {{char}}" },
          { role: "user", text: "Ready?" },
        ],
        tail: [{ role: "system", text: "Continue cleanly." }],
      },
    }
    const rows: Rows = {
      pack: {
        id: PackId.make("base"),
        name: "H",
        entries: [{ id: "brief", activation: "always", text: "Keep it short." }],
      },
    }
    const sdkCaptured: FakeCall["prompt"][] = []
    const callEvents: Extract<Event, { kind: "call" }>[] = []
    const s = makeSession({
      card,
      rows: () => rows,
      hat: (id) => (id === hat.id ? hat : undefined),
      budget: () => windowBudget(),
      model: (phase) => {
        const m = fake((o) => {
          if (phase === "narrate") {
            sdkCaptured.push(o.prompt)
          }
          return { text: phase === "narrate" ? "First reply prose." : "done" }
        })
        if (phase === "narrate") {
          return {
            ...m,
            format,
            prefill: format !== "anthropic",
            reasoningBack: format !== "anthropic",
            cache: format === "anthropic" ? ("1h" as const) : undefined,
            hat: hat.id,
          }
        }
        return m
      },
    })

    // Greet + turn 1
    await Effect.runPromise(Stream.runDrain(s.perform({ kind: "greet", greeting: 0 })))
    await Effect.runPromise(
      Stream.runForEach(
        s.perform({
          kind: "advance",
          parent: s.log.head,
          input: { text: "Check the deck", invoke: [ResourceId.make("card:player-badge")] },
        }),
        (e) =>
          Effect.sync(() => {
            if (e.kind === "call" && e.phase === "narrate") callEvents.push(e)
          }),
      ),
    )

    // Preview right after greet (matching turn 1 inputs & no lookup read)!
    const greetNode = Log.chain(s.log, NodeId.make(0))
    const previewTurn1 = as(
      "story",
      previewNarrate({
        card,
        rows,
        hat,
        connection: {
          format,
          prefill: format !== "anthropic",
          reasoningBack: format !== "anthropic",
          cache: format === "anthropic" ? "1h" : undefined,
        },
        facet: "story",
        storyId: StoryId.make(1),
        branchHead: null,
        storyPath: greetNode,
        nodeId: NodeId.make(0),
        input: { text: "Check the deck", invoke: [ResourceId.make("card:player-badge")] },
      }),
    )
    assert.equal(callEvents.length, 1)
    assert.equal(sdkCaptured.length, 1)
    const [call] = callEvents
    assert.deepEqual(previewTurn1.messages, call.msgs)
    assertSdkPrompt(sdkCaptured[0], previewTurn1.wiredMessages ?? previewTurn1.messages)
    // The preview body sends no raw template equal to the slice it is shown as
    for (const tr of previewTurn1.traces) {
      const m = previewTurn1.messages[tr.index]
      const text =
        typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join("")
      for (const sp of tr.spans) assert.notEqual(sp.source.rawText, text.slice(sp.start, sp.end))
      if (tr.source) assert.notEqual(tr.source.rawText, text)
    }
    assert.equal(call.trace?.length, call.msgs.length)
    assert.deepEqual(
      call.trace,
      JSON.parse(JSON.stringify(previewTurn1.traces, (key, value) => (key === "rawText" ? undefined : value))),
    )

    // Now check Turn 2 with unread secret-map + section and simulated reading ONLY secret-map face
    const turn2PreviewBefore = as(
      "story",
      previewNarrate({
        card,
        rows,
        hat,
        connection: {
          format,
          prefill: format !== "anthropic",
          reasoningBack: format !== "anthropic",
          cache: format === "anthropic" ? "1h" : undefined,
        },
        facet: "story",
        storyId: StoryId.make(1),
        branchHead: null,
        storyPath: Log.chain(s.log, s.log.head),
        nodeId: s.log.head,
        input: { text: "Read the compass" },
      }),
    )
    const secretEntry = turn2PreviewBefore.resources.find((r) => r.resourceId === "card:secret-map")!
    assert.equal(secretEntry.inCatalog, true)
    assert.equal(secretEntry.access.model, true)
    assert.equal(secretEntry.access.player, false)

    const turn2ReadFace = as(
      "story",
      previewNarrate({
        card,
        rows,
        hat,
        connection: {
          format,
          prefill: format !== "anthropic",
          reasoningBack: format !== "anthropic",
          cache: format === "anthropic" ? "1h" : undefined,
        },
        facet: "story",
        storyId: StoryId.make(1),
        branchHead: null,
        storyPath: Log.chain(s.log, s.log.head),
        nodeId: s.log.head,
        input: { text: "Read the map" },
        assumedReads: ["card:secret-map"],
      }),
    )
    const secEntryAfter = turn2ReadFace.resources.find((r) => r.resourceId === "card:secret-map")!
    assert.equal(secEntryAfter.residencyStatus, "delivered_this_turn")
    assert.equal(secEntryAfter.inCatalog, false)
    assert.equal(secEntryAfter.sections[0]?.inCatalog, true)
    assert.equal(secEntryAfter.sections[0]?.deliveredThisTurn, false)
  }
})

// 4. Resident face + unread section side by side & parts wholeMessage trace
test("Resident face + unread section side by side & parts wholeMessage trace", async () => {
  const card: Card = {
    id: CardId.make("parts-res"),
    title: "Parts & Sections",

    fiction: [],
    greetings: [{ text: "Hi" }],
    lore: [
      {
        id: "archive",
        layers: ["Archive hook. Archive body."],
        sections: [
          { id: "s1", text: "Sec 1 hook. Sec 1 text." },
          { id: "s2", text: "Sec 2 hook. Sec 2 text." },
        ],
        unlock: { all: [] },
        offer: { all: [] },
        access: { model: true, player: false },
        residency: "window",
      },
    ],
    guard: [],
  }
  const s = makeSession({
    card,
    rows: () => ({}),
    model: () => fake(() => ({ text: "ok" })),
  })
  await Effect.runPromise(Stream.runDrain(s.perform({ kind: "greet", greeting: 0 })))
  // Simulate a prior turn that already froze `card:archive` and produced reasoning parts!
  const archRev = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      connection: { format: "openai-compatible", prefill: true, reasoningBack: true },
      facet: "card",
      input: { text: "Ask." },
      assumedReads: ["card:archive"],
    }),
  ).resources.find((r) => r.resourceId === "card:archive")!.residentRevision!

  const [nextLog, written] = Log.add(s.log, {
    parent: NodeId.make(0),
    input: { text: "Ask archive" },
    read: [{ id: "archive", layer: 1 }],
    deliveries: [
      {
        resourceId: ResourceId.make("card:archive"),
        revision: archRev,
        title: "Archive hook.",
        text: "Archive hook. Archive body.",
        source: "card",
        residency: "window",
      },
    ],
    proseStatus: "generated",
    reply: [
      { type: "reasoning", text: "Internal reasoning" },
      { type: "text", text: "Spoken prose." },
    ],
    theaters: {},
  })
  const pv = as(
    "story",
    previewNarrate({
      card,
      rows: {},
      connection: { format: "gemini", prefill: true, reasoningBack: true },
      facet: "story",
      storyId: StoryId.make(1),
      branchHead: null,
      storyPath: Log.chain(nextLog, written.node!.id),
      nodeId: written.node!.id,
      input: { text: "Next question" },
    }),
  )
  const resumed = makeSession({
    card,
    rows: () => ({}),
    store: { read: () => Log.snapshot(nextLog), write: () => {} },
    model: (phase) => ({
      ...fake((o) => {
        if (phase === "narrate") assertSdkPrompt(o.prompt, pv.wiredMessages ?? pv.messages)
        return { text: "ok" }
      }),
      format: "gemini",
      reasoningBack: true,
    }),
  })
  await Effect.runPromise(
    Stream.runDrain(resumed.perform({ kind: "advance", parent: nextLog.head, input: { text: "Next question" } })),
  )
  // Multi-state simultaneous: archive face is resident_in_window AND 2 sections remain in catalog!
  const arch = pv.resources.find((r) => r.resourceId === "card:archive")!
  assert.equal(arch.residencyStatus, "resident_in_window")
  assert.equal(arch.inCatalog, false)
  assert.equal(arch.sections.filter((sec) => sec.inCatalog).length, 2)
  // Reasoning parts history reply uses wholeMessage attribution + gemini converts mid-conversation system -> user!
  const partsTrace = pv.traces.find((t) => t.source?.nodeId === written.node!.id && t.role === "assistant")!
  assert.equal(partsTrace.wholeMessage, true)
  assert.equal(partsTrace.partSummary?.reasoningCount, 1)
  assert.equal(partsTrace.source?.nodeId, written.node!.id)
  const turnTrace = pv.traces.find((t) => t.zone === "turn")!
  assert.equal(turnTrace.role, "system")
  assert.equal(turnTrace.wiredRole, "user")
})

test("Only the selected card opening contributes history holes, including under tool wrap", () => {
  const card: Card = {
    id: CardId.make("opening-holes"),
    fiction: [],
    greetings: [{ text: "{{unused}}" }, { text: "Welcome {{user}}." }],
    lore: [],
    guard: [],
  }
  const wrap: Hat = { id: HatId.make("wrap"), name: "Wrap", deliver: "tool", wrap: true }
  for (const hat of [undefined, wrap]) {
    const opts = {
      facet: "card",
      card,
      rows: {},
      ...(hat && { hat }),
      input: { text: "{{literal}}" },
      connection: { format: "anthropic", prefill: false, tools: true, reasoningBack: true },
    } as const
    const holes = (pv: PreviewNarrateResult) => pv.diagnostics.find((d) => d.code === "unfilled_holes")?.holes
    const opening = previewNarrate({ ...opts, greetingIndex: 1 })
    assert.equal(Boolean(opening.wrap), Boolean(hat))
    assert.deepEqual(holes(opening), ["user"])
    const named = { ...card, persona: { name: "Lin" } }
    assert.equal(holes(previewNarrate({ ...opts, greetingIndex: 1, card: named })), undefined)
    const scene = { state: {}, history: [{ id: 0, prose: "{{literal}}" }] }
    assert.equal(holes(previewNarrate({ ...opts, scene })), undefined)
  }
})

test("Preview persona names reflect bindings and labels only summarize unnamed profiles", () => {
  const card: Card = { id: CardId.make("under"), fiction: [], greetings: [], lore: [], guard: [] }
  const text = "A traveler. More detail."
  const unnamed = { ...card, persona: { text } }
  assert.deepEqual(personaUnder(unnamed, {}), { label: "A traveler.", from: "card" })
  assert.deepEqual(personaUnder({ ...card, persona: { name: " Lin ", text } }, {}), { name: "Lin", from: "card" })
  assert.deepEqual(personaUnder(card, { persona: { id: "p", text, name: " Lin ", yields: true } }), {
    id: "p",
    name: "Lin",
    from: "default",
  })
  assert.deepEqual(personaUnder(unnamed, { persona: { id: "p", text, name: "" } }), {
    id: "p",
    label: "A traveler.",
    from: "pick",
  })
  assert.deepEqual(personaUnder(card, { persona: { id: "p", text, name: "bad\nname" } }), {
    id: "p",
    label: "A traveler.",
    from: "pick",
  })
  assert.ok("none" in personaUnder(unnamed, { persona: null }))
  assert.ok("none" in personaUnder({ ...unnamed, hasPlayerCharacter: false }, {}))
})

// 6. Unconfigured routing (`format: undefined`), scoped `unfilled_holes`, and head `when` vs `events` consistency
test("Unconfigured routing (`format: undefined`), scoped `unfilled_holes`, and head `when` vs `events` consistency", () => {
  const card: Card = {
    id: CardId.make("edge-card"),
    title: "Edge Card",

    fiction: [
      { id: "ev-frag", label: "Event Frag", when: { event: "alarm" }, text: "Alarm sounded." },
      { id: "hole-frag", label: "Hole Frag", text: "Hello {{user}}." },
    ],
    greetings: [{ text: "Unused greeting with {{unused_hole}}." }],
    lore: [{ activation: "always" as const, id: "setting", text: "A quiet room." }],
    guard: [],
  }
  const pv = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      connection: { prefill: true, reasoningBack: true, routingSource: "none" },
      facet: "card",
      greetingIndex: null,
      events: ["alarm"],
      input: { text: "literal {{player}}", note: "literal {{playerNote}}" },
    }),
  )
  // No format configured -> wire() is not applied and wiredRole stays undefined
  assert.equal(pv.connection.format, undefined)
  assert.equal(pv.wiredMessages, undefined)
  assert.ok(pv.traces.every((tr) => tr.wiredRole === undefined))
  // `unfilled_holes` only reports holes present in assembled messages, with structured `holes`
  const holeDiag = pv.diagnostics.find((d) => d.code === "unfilled_holes")
  assert.ok(holeDiag)
  assert.deepEqual(holeDiag.holes, ["user"])
  // `evaluateHead` does not pass events; `enrichSourceWhen` matches so omitted `ev-frag` has passed: false
  const evOmitted = pv.omitted.find((o) => o.category === "fiction" && o.id === "ev-frag")
  assert.ok(evOmitted && evOmitted.reason === "when_false")
  assert.equal(evOmitted.source.whenResult, false)
  assert.equal(evOmitted.source.whenDetails?.[0]?.passed, false)
})

// 7. Short-circuit `any`/`all` in real session & preview, dynamic greeting outcome separation,
//    field sanitization, and multi-turn lore depth + superseded resident `modelSelectable`
test("Short-circuit `any`/`all` in real session & preview, dynamic greeting outcome separation", async () => {
  // 7a. Short-circuit condition: `any` first branch true, second branch compares enum field as number
  const scCard: Card = {
    id: CardId.make("sc-card"),
    title: "Short Circuit",
    fiction: [
      {
        id: "sc-frag",
        label: "SC",
        when: {
          any: [
            { path: "phase", is: "intro" },
            { path: "phase", op: "gte", value: 2 },
          ],
        },
        text: "Intro fiction.",
      },
    ],
    greetings: [{ note: "Open with an alarm.", events: ["alarm"] }],
    lore: [
      {
        id: "secret",
        layers: ["Secret layer 1.", "Secret layer 2."],
        unlock: [{ all: [] }],
        offer: { event: "alarm" },
        access: { model: true, player: false },
      },
      {
        id: "archive",
        layers: ["Archive layer 1.", "Archive layer 2."],
        unlock: [{ all: [] }, { path: "depth", op: "gte", value: 2 }],
        offer: { all: [] },
        access: { model: true, player: false },
      },
    ],
    guard: [],
    state: {
      schema: {
        type: "object",
        properties: {
          phase: { type: "string", enum: ["intro", "mid"] },
          depth: { type: "integer", minimum: 0, maximum: 5 },
        },
        required: ["phase", "depth"],
      },
      initial: { phase: "intro", depth: 1 },
    },
  }

  // Real session act must not throw on short-circuited branch
  const scSession = makeSession({
    card: scCard,
    rows: () => ({}),
    model: () => fake(() => ({ text: "Safe reply." })),
  })
  await Effect.runPromise(Stream.runDrain(scSession.perform({ kind: "advance", parent: null, input: { text: "Go" } })))

  // Preview on short-circuited `any` marks 2nd detail as `skipped: true`, does not leak opening `alarm` into Outcome,
  // and sanitizes out-of-range/unknown fields.
  const scPreview = as(
    "card",
    previewNarrate({
      card: scCard,
      rows: {},
      connection: { prefill: true, reasoningBack: true, routingSource: "none" },
      facet: "card",
      greetingIndex: 0,
      fields: { "/depth": 999, "/typo": 42 },
    }),
  )
  const scSpan = scPreview.traces.flatMap((t) => t.spans).find((sp) => sp.source.fragmentId === "sc-frag")
  assert.ok(scSpan)
  assert.equal(scSpan.source.whenDetails?.[0]?.passed, true)
  assert.equal(scSpan.source.whenDetails?.[1]?.skipped, true)
  // The opening's alarm discloses the secret before narration.
  assert.equal(scPreview.resources.find((r) => r.resourceId === "card:secret")?.windowNextLayer, 2)
  assert.match(JSON.stringify(scPreview.messages), /Secret layer 2\./)
  // Field sanitization: out-of-range `depth: 999` ignored (stays at initial 1), undeclared `typo` dropped
  assert.equal(scPreview.fields.find((f) => f.path === "/depth")?.value, 1)
  assert.deepEqual(
    scPreview.fields.map((f) => f.path),
    ["/phase", "/depth"],
  )
  assert.ok(!JSON.stringify(scPreview.messages).includes("typo"))

  // The opening state determines this call's automatic deliveries.
  const openingCard: Card = {
    ...scCard,
    greetings: [{ text: "Title", note: "Begin.", patches: [{ op: "replace", path: "/depth", value: 2 }] }],
    lore: [
      {
        id: "new-entry",
        layers: ["New entry."],
        activation: "always",
        unlock: { path: "depth", is: 2 },
        offer: { any: [] },
      },
    ],
  }
  const opening = as(
    "card",
    previewNarrate({ card: openingCard, rows: {}, facet: "card", connection: scPreview.connection }),
  )
  assert.equal(opening.opening.greetings[0]?.noteOnly, true)
  const depth = opening.fields.find((f) => f.path === "/depth")!
  assert.deepEqual([depth.value, depth.initial], [2, 2])
  const trial = as(
    "card",
    previewNarrate({
      card: {
        ...openingCard,
        greetings: [
          { text: "Title", note: "Begin.", patches: [{ op: "replace", path: "/depth", value: 2 }], events: ["seen"] },
        ],
        lore: [{ ...openingCard.lore[0], offer: { not: { event: "night" } } }],
      },
      rows: {},
      facet: "card",
      connection: scPreview.connection,
      input: { text: "trial", note: "aside" },
    }),
  )
  assert.deepEqual(trial.opening.eventOptions, ["seen", "night"])
  assert.ok(trial.messages.some((m) => typeof m.content === "string" && m.content.includes("Begin.\n\naside")))
  const session = makeSession({ card: openingCard, rows: () => ({}), model: () => fake(() => ({ text: "ok" })) })
  const openingCalls = await Effect.runPromise(Stream.runCollect(session.perform({ kind: "greet", greeting: 0 })))
  const narrator = Array.from(openingCalls).find((e) => e.kind === "call" && e.phase === "narrate")
  assert.ok(narrator?.kind === "call")
  assert.deepEqual(opening.messages, narrator.msgs)
  assert.equal(opening.fields.find((f) => f.path === "/depth")?.value, 2)

  // 7b. Superseded resident lore entry: resident at layer 1, now unlocked to layer 2 -> inCatalog && modelSelectable
  // The story facet reads the path's field adjustment, which sets the depth that unlocks layer 2.
  const descendCard = scCard
  const supersededPv = as(
    "story",
    previewNarrate({
      card: descendCard,
      rows: {},
      connection: { prefill: true, reasoningBack: true, routingSource: "none" },
      facet: "story",
      storyId: StoryId.make(1),
      branchHead: null,
      storyPath: [
        {
          id: NodeId.make(1),
          parent: null,
          input: { text: "Turn 1 {{literal}}" },
          read: [{ id: "archive", layer: 1 }],
          deliveries: [
            {
              resourceId: ResourceId.make("card:archive"),
              source: "card",
              title: "Archive layer 1.",
              text: "Archive layer 1.",
              revision: "layer:1",
              residency: "window",
            },
          ],
          proseStatus: "generated",
          over: "passage",
          stages: { passage: { status: "failed" } },
          reply: [{ type: "text", text: "Reply 1 {{foo}}." }],
          theaters: {},
          record: { patches: [{ op: "replace", path: "/depth", value: 2 }], events: [] },
        },
      ],
      nodeId: NodeId.make(1),
      input: { text: "Turn 2" },
    }),
  )
  assert.ok(supersededPv.diagnostics.some((d) => d.code === "terminal_node"))
  // a failed passage holds no turn back: nothing to diagnose
  assert.ok(!supersededPv.diagnostics.some((d) => (d.code as string) === "passage_pending"))
  assert.ok(!supersededPv.diagnostics.some((d) => d.code === "unfilled_holes"))
  const secRes = supersededPv.resources.find((r) => r.resourceId === "card:archive")!
  assert.equal(supersededPv.fields.find((f) => f.path === "/depth")?.value, 2)
  assert.equal(secRes.unlockedLayer, 2)
  assert.equal(secRes.residencyStatus, "resident_in_window")
  assert.equal(secRes.inCatalog, true)
  assert.equal(secRes.modelSelectable, true)
})

// 7. Hat.deliver === "tool": lead span attribution, session parity, `deliver_needs_tools`, and `prefill_disallowed`
test('Hat.deliver === "tool": lead span attribution, session parity, `deliver_needs_tools`, and `prefill_disallowed`', async () => {
  const card: Card = {
    id: CardId.make("tool-deliver-card"),
    title: "Tool Deliver",

    fiction: [],
    greetings: [{ text: "Evening." }],
    lore: [{ activation: "always" as const, id: "setting", text: "Harbor at dusk." }],
    guard: [],
  }
  const toolHat: Hat = {
    id: HatId.make("tool-hat"),
    name: "Narrative Tool Hat",
    deliver: "tool",
    narrate: {
      head: [{ role: "system", text: "HAT-HEAD-SYS" }],
      tail: [{ role: "user", text: "HAT-TAIL-USER" }],
    },
  }
  const pv = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: toolHat,
      connection: { format: "gemini", prefill: false, tools: true, reasoningBack: true },
      facet: "card",
      greetingIndex: 0,
      input: { text: "Look around." },
    }),
  )
  assert.equal(pv.connection.deliver, "tool")
  assert.equal(pv.connection.tools, true)
  assert.equal(pv.wireError, undefined)
  assert.ok(!pv.diagnostics.some((d) => d.code === "deliver_needs_tools"))
  const leadTrace = pv.traces[0]
  assert.equal(leadTrace.zone, "head")
  assert.equal(leadTrace.subzone, "lead")
  const leadSpan = leadTrace.spans.find((s) => s.source.path === "harness.narrate.deliver")!
  assert.ok(leadSpan)
  assert.equal(leadSpan.source.kind, "harness")
  assert.equal(leadSpan.source.builtIn, true)
  const leadText = typeof pv.messages[0].content === "string" ? pv.messages[0].content : ""
  assert.ok(leadText.includes("calling the narrative tool"))

  // Parity with `makeSession` wearing the same `deliver: "tool"` hat
  const s = makeSession({
    card,
    rows: () => ({}),
    hat: (id) => (id === toolHat.id ? toolHat : undefined),
    model: (phase) => ({
      ...fake((o) => {
        if (phase === "narrate") assertSdkPrompt(o.prompt, pv.wiredMessages ?? pv.messages)
        return { text: "Scene prose." }
      }),
      format: "gemini",
      prefill: false,
      tools: true,
      reasoningBack: true,
      hat: toolHat.id,
    }),
  })
  await Effect.runPromise(Stream.runDrain(s.perform({ kind: "greet", greeting: 0 })))
  await Effect.runPromise(
    Stream.runDrain(s.perform({ kind: "advance", parent: NodeId.make(0), input: { text: "Look around." } })),
  )

  // `deliver_needs_tools` error when connection.tools === false
  const noTools = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: toolHat,
      connection: { format: "openai-compatible", prefill: true, tools: false, reasoningBack: true },
      facet: "card",
      input: { text: "Look around." },
    }),
  )
  const needsToolsDiag = noTools.diagnostics.find((d) => d.code === "deliver_needs_tools")
  assert.ok(needsToolsDiag)
  assert.equal(needsToolsDiag.level, "error")
  assert.equal(needsToolsDiag.source?.hatId, toolHat.id)

  // `prefill_disallowed` error when hat.deliver === "tool" and messages end in assistant, even if connection.prefill === true
  const prefillToolHat: Hat = {
    ...toolHat,
    narrate: { tail: [{ role: "assistant", text: "Start here:" }] },
  }
  const toolPrefill = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: prefillToolHat,
      connection: { format: "openai-compatible", prefill: true, tools: true, reasoningBack: true },
      facet: "card",
      input: { text: "Look around." },
    }),
  )
  assert.equal(toolPrefill.wireError?.code, "prefill_disallowed")
  assert.equal(toolPrefill.wireError?.format, "openai-compatible")
  assert.equal(toolPrefill.wireError?.source?.hatSlot, "tail")

  // Unconfigured format (`routingSource: "none"`) still surfaces the `prefill_disallowed` error for deliver: "tool"
  const unroutedPrefill = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: prefillToolHat,
      connection: { prefill: true, tools: true, reasoningBack: true, routingSource: "none" },
      facet: "card",
      input: { text: "Look around." },
    }),
  )
  assert.equal(unroutedPrefill.wireError?.code, "prefill_disallowed")
  assert.equal(unroutedPrefill.wireError?.format, undefined)
  assert.equal(unroutedPrefill.wireError?.source?.hatSlot, "tail")

  // No trial input after an opening: the input keeps its place after the history, so a connection without prefill (or
  // tool delivery) reports no conflict; the hat's tail alone makes one.
  for (const hat of [undefined, { ...toolHat, narrate: {} }]) {
    const blank = as(
      "card",
      previewNarrate({
        card,
        rows: {},
        hat,
        connection: { format: "gemini", prefill: false, tools: true, reasoningBack: true },
        facet: "card",
        greetingIndex: 0,
      }),
    )
    const at = blank.traces.findIndex((t) => t.subzone === "input")
    assert.equal(blank.traces[at - 1]?.zone, "history")
    assert.equal(blank.traces[at - 1]?.role, "assistant")
    assert.deepEqual([blank.traces[at]?.role, blank.traces[at]?.chars], ["user", 0])
    assert.equal(blank.traces[at]?.source?.label, "input")
    assert.equal(blank.wireError, undefined)
    assert.deepEqual(blank.diagnostics, [])
  }
})

// 8. Protocol-shell Hat: all 4 narrate slots, paired tool handshakes, assistant reasoning,
//    `hat_needs_tools` diagnostic, and 100% live `makeSession` parity across anthropic, gemini, and openai-compatible
test("Protocol-shell Hat: all 4 narrate slots, paired tool handshakes, assistant reasoning", async () => {
  const card: Card = {
    id: CardId.make("shell-preview-card"),
    title: "Shell Preview",

    persona: { name: "Leo", text: "Companion of {{char}}." },
    fiction: [{ id: "f1", text: "Starlight falls." }],
    greetings: [{ text: "Welcome {{user}}." }],
    lore: [{ activation: "always" as const, id: "setting", text: "Observatory dome." }],
    guard: [],
    theaters: [
      {
        id: ProductId.make("inner"),
        text: "Silent thought.",
        on: true,
      },
    ],
    names: { char: "Astra" },
  }
  const rows: Rows = {}
  const shellHat: Hat = {
    id: HatId.make("shell-hat"),
    name: "Full Protocol Hat",
    narrate: {
      lead: [{ role: "system", text: "Protocol lead for {{char}}." }],
      head: [
        {
          role: "tool",
          toolName: "sync_world",
          toolInput: '{"dome":true,"who":"{{char}}","seen":["{{user}}",{"by":"{{char}}"}]}',
          text: "Synced {{char}} & {{user}}.",
          reasoning: "Syncing {{char}}.",
        },
      ],
      turn: [{ role: "system", text: "Turn anchor for {{user}}." }],
      tail: [{ role: "user", text: "Proceed in character." }],
    },
  }

  for (const format of ["anthropic", "gemini", "openai-compatible"] as const) {
    const pv = as(
      "card",
      previewNarrate({
        card,
        rows,
        hat: shellHat,
        connection: { format, prefill: false, tools: true, reasoningBack: true, cache: "5m" },
        facet: "card",
        greetingIndex: 0,
        input: { text: "Open the shutter.", note: "Slowly." },
      }),
    )
    assert.equal(pv.wireError, undefined)
    assert.ok(!pv.diagnostics.some((d) => d.code === "hat_needs_tools"))

    // `narrate.lead` is message 0, `<world>` message 1
    assert.equal(pv.traces[0]?.subzone, "hat-lead")
    assert.equal(pv.traces[0]?.source?.hatSlot, "lead")
    assert.equal(pv.messages[0]?.content, "Protocol lead for Astra.")
    assert.equal(pv.traces[1]?.subzone, "standing_context")

    // `hat-turn` sits immediately before player `input`, and `wire()` rewrites `system` after `tool` on anthropic/gemini
    const hatTurnIdx = pv.traces.findIndex((t) => t.subzone === "hat-turn")
    assert.ok(hatTurnIdx > 0)
    assert.equal(pv.traces[hatTurnIdx + 1]?.subzone, "input")
    const toolTraceIdx = pv.traces.findIndex((t) => t.role === "tool")
    assert.equal(pv.traces[toolTraceIdx]?.partSummary?.toolResultCount, 1)
    // The handshake's arguments are filled in their JSON string values; the call keeps its reasoning's raw template.
    const call = pv.messages[toolTraceIdx - 1]
    const callPart = Array.isArray(call?.content) ? call.content.find((p) => p.type === "tool-call") : undefined
    assert.deepEqual(callPart && "input" in callPart && callPart.input, {
      dome: true,
      who: "Astra",
      seen: ["Leo", { by: "Astra" }],
    })
    assert.equal(pv.traces[toolTraceIdx - 1]?.source?.rawText, "Syncing {{char}}.")
    assert.equal(pv.traces[toolTraceIdx]?.source?.rawText, "Synced {{char}} & {{user}}.")

    // Exact parity with live `makeSession`
    const s = makeSession({
      card,
      rows: () => rows,
      hat: (id) => (id === shellHat.id ? shellHat : undefined),
      model: (phase) => ({
        ...fake((o) => {
          if (phase === "narrate") assertSdkPrompt(o.prompt, pv.wiredMessages ?? pv.messages)
          return { text: "Scene prose." }
        }),
        format,
        prefill: false,
        tools: true,
        reasoningBack: true,
        cache: "5m",
        hat: shellHat.id,
      }),
    })
    await Effect.runPromise(Stream.runDrain(s.perform({ kind: "greet", greeting: 0 })))
    await Effect.runPromise(
      Stream.runDrain(
        s.perform({ kind: "advance", parent: NodeId.make(0), input: { text: "Open the shutter.", note: "Slowly." } }),
      ),
    )
  }

  // `hat_needs_tools` diagnostic surfaces when `connection.tools === false` and Hat has a `role: "tool"` handshake
  const noTools = as(
    "card",
    previewNarrate({
      card,
      rows,
      hat: shellHat,
      connection: { format: "openai-compatible", prefill: true, tools: false, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  const hatToolsDiag = noTools.diagnostics.find((d) => d.code === "hat_needs_tools")
  assert.ok(hatToolsDiag)
  assert.equal(hatToolsDiag.level, "error")
  assert.equal(hatToolsDiag.source?.hatId, shellHat.id)
  assert.equal(hatToolsDiag.source?.hatSlot, "head")

  const omittedHandshake = as(
    "card",
    previewNarrate({
      card,
      rows,
      hat: { ...shellHat, narrate: { head: [{ role: "tool", toolName: "ack", text: "{{missing}}" }] } },
      connection: { format: "openai-compatible", prefill: true, tools: false, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  assert.ok(!omittedHandshake.omitted.some((item) => item.source?.hatId === shellHat.id))
  assert.ok(omittedHandshake.diagnostics.some((d) => d.code === "hat_needs_tools"))

  // Reasoning-only assistant tail triggers `prefill_disallowed` when `prefill === false`; tool-result tail does NOT
  const reasoningTailPreview = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: {
        id: HatId.make("r-tail"),
        name: "Reasoning Tail",
        narrate: { tail: [{ role: "assistant", text: "", reasoning: "Begin thinking..." }] },
      },
      connection: { format: "openai-compatible", prefill: false, tools: true, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  assert.equal(reasoningTailPreview.wireError?.code, "prefill_disallowed")
  assert.equal(reasoningTailPreview.wireError?.source?.hatSlot, "tail")
  // anthropic never sends written reasoning: the reasoning-only tail is left out (no prefill, no `content: []`) and said so
  const anthropicTail = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: {
        id: HatId.make("r-tail"),
        name: "Reasoning Tail",
        narrate: { tail: [{ role: "assistant", text: "", reasoning: "Begin thinking..." }] },
      },
      connection: { format: "anthropic", prefill: false, tools: true, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  assert.equal(anthropicTail.wireError, undefined)
  const unsigned = anthropicTail.diagnostics.find((d) => d.code === "reasoning_unsigned")
  assert.equal(unsigned?.source?.hatSlot, "tail")
  assert.notEqual(anthropicTail.wiredMessages?.at(-1)?.role, "assistant")
  assert.equal(anthropicTail.wiredMessages?.length, anthropicTail.messages.length - 1)
  assert.equal(anthropicTail.traces.at(-1)?.wiredRole, undefined)
  assert.equal(anthropicTail.traces.at(-2)?.wiredRole, anthropicTail.wiredMessages?.at(-1)?.role)

  const toolTailPreview = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: {
        id: HatId.make("t-tail"),
        name: "Tool Tail",
        narrate: { tail: [{ role: "tool", toolName: "ready_check", text: "ok" }] },
      },
      connection: { format: "anthropic", prefill: false, tools: true, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  assert.equal(toolTailPreview.wireError, undefined)
})

// A tool handshake's arguments: holes fill inside JSON string values (a name with a quote or a newline stays a string),
// and unknown names remain in their original fields.
test("A tool handshake's arguments: holes fill inside JSON string values", () => {
  const tool = (toolInput: string): Hat => ({
    id: HatId.make("h"),
    name: "H",
    narrate: { head: [{ role: "tool", toolName: "t", toolInput, text: "ok", reasoning: "Ask {{char}}." }] },
  })
  const names = { char: 'A "B"\nC' }
  const filled = prepareHat(tool('{"who":"{{char}}","n":1}'), names)
  const e = filled.hat.narrate?.head?.[0]
  assert.ok(e?.role === "tool")
  assert.deepEqual(JSON.parse(e.toolInput!), { who: 'A "B"\nC', n: 1 })
  assert.equal(e.reasoning, 'Ask A "B"\nC.')
  assert.equal(filled.sources.head[0]?.rawReasoning, "Ask {{char}}.")
  assert.equal(filled.sources.head[0]?.rawText, "ok")
  assert.equal(prepareHat(tool("not json {{char}}"), names).hat.narrate?.head?.[0]?.role, "tool")
  const holed = prepareHat(tool('{"who":"{{missing}}"}'), names)
  const entry = holed.hat.narrate?.head?.[0]
  assert.ok(entry?.role === "tool")
  assert.equal(entry.toolInput, '{"who":"{{missing}}"}')
  assert.deepEqual(holed.omitted, [])
})

// The delivery tool (#221) and the hat's wrap (#220) through preview: `{{tool}}` in the hat's texts, the meta, the
// wrapped messages, the refusal as a diagnostic, and parity with the session's real request under the same hat.
test("The delivery tool (#221) and the hat's wrap (#220) through preview: `{{tool}}` in the hat's texts, the meta", async () => {
  const card: Card = {
    id: CardId.make("wrap-card"),
    title: "Wrap",

    fiction: [],
    greetings: [{ text: "Evening." }],
    lore: [{ activation: "always" as const, id: "setting", text: "Harbor at dusk." }],
    guard: [],
    names: { char: "Lin" },
  }
  // Text delivery treats {{tool}} as an ordinary name.
  const textHat: Hat = {
    id: HatId.make("th"),
    name: "TH",
    narrate: { tail: [{ role: "user", text: "Use {{tool}}." }] },
  }
  const tp = prepareHat(textHat, { tool: "a Names value" })
  assert.equal(tp.hat.narrate?.tail?.[0]?.text, "Use a Names value.") // nothing of the harness's here: an ordinary name
  const tq = prepareHat(textHat, {})
  assert.equal(tq.hat.narrate?.tail?.[0].text, "Use {{tool}}.")
  assert.deepEqual(tq.omitted, [])
  // under tool delivery the harness fills it, over a Names key of the same spelling; descriptions expand names
  const toolHat: Hat = {
    id: HatId.make("wh"),
    name: "Wrap Hat",
    deliver: "tool",
    toolChoice: "force",
    tool: { name: "actual_content", description: "For {{char}}: {{context}}", param: "{{char}}'s whole reply." },
    narrate: {
      lead: [{ role: "system", text: "Shell for {{tool}}." }],
      head: [{ role: "system", text: "HEAD {{tool}}" }],
    },
  }
  const pp = prepareHat(toolHat, { char: "Lin", tool: "SHADOW" })
  assert.equal(pp.hat.narrate?.lead?.[0]?.text, "Shell for actual_content.")
  assert.equal(pp.hat.tool?.param, "Lin's whole reply.")
  // outside wrap `{{context}}` is a hole nothing fills: the hat's description does not go out, and is listed
  assert.equal(pp.hat.tool?.description, "For Lin: {{context}}")
  const unwrapped = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: toolHat,
      connection: { format: "anthropic", prefill: false, tools: true, reasoningBack: true },
      facet: "card",
      input: { text: "Look." },
    }),
  )
  assert.equal(unwrapped.connection.wrap, undefined)
  assert.equal(unwrapped.wrap, undefined)
  assert.deepEqual(
    [unwrapped.connection.tool?.name, unwrapped.connection.tool?.description, unwrapped.connection.tool?.param],
    ["actual_content", "Deliver the complete scene narration.", "Lin's whole reply."],
  )
  assert.equal(unwrapped.connection.tool?.sources.param.kind, "hat")
  assert.ok(unwrapped.omitted.some((o) => o.id === "tool.description" && o.reason === "invalid"))
  assert.ok(
    (unwrapped.messages[unwrapped.traces.find((t) => t.subzone === "lead")!.index].content as string).includes(
      "by calling the actual_content tool",
    ),
    "narrate.deliver names the tool in force",
  )
  assert.ok(unwrapped.traces.some((t) => t.breakpoint)) // no wrap: the prefix cache as today

  // wrap: the lead stays, the fallback user message ends the shell, the rest is in the description
  const wrapHat: Hat = { ...toolHat, wrap: true }
  const pv = as(
    "card",
    previewNarrate({
      card,
      rows: {},
      hat: wrapHat,
      connection: { format: "anthropic", prefill: false, tools: true, reasoningBack: true, cache: "1h" },
      facet: "card",
      greetingIndex: 0,
      input: { text: "Look." },
    }),
  )
  assert.equal(pv.connection.wrap, true)
  assert.equal(pv.connection.toolChoice, "force")
  assert.deepEqual(
    pv.messages.map((m) => [m.role, m.content]),
    [
      ["system", "Shell for actual_content."],
      ["user", "Read the actual_content tool's description, then call it with your reply."],
    ],
  )
  assert.ok(pv.traces.every((t) => !t.breakpoint))
  const d = pv.connection.tool!.description
  assert.ok(d.startsWith('For Lin: <message role="system">\n'))
  assert.ok(d.includes('<message role="system">\nHEAD actual_content\n</message>'))
  assert.ok(d.includes('<message role="assistant">\nEvening.\n</message>'))
  assert.ok(d.endsWith('<message role="user">\nLook.\n</message>'))
  assert.equal(pv.connection.tool!.sources.description.path, "tool.description")
  assert.deepEqual(
    pv.wrap?.traces.map((t) => t.subzone),
    ["lead", "standing_context", "hat-head", "history", "input"],
  )
  const wrapped = pv.wrap
  for (const s of wrapped.sections) {
    const tr = wrapped.traces[s.trace]
    const m = wrapped.messages[tr.index]
    if (typeof m.content === "string") assert.equal(d.slice(s.body.start, s.body.end), m.content)
    for (const sp of tr.spans) assert.ok(sp.end <= s.body.end - s.body.start)
  }
  assert.ok(!pv.diagnostics.some((x) => x.level === "error"), JSON.stringify(pv.diagnostics))

  // parity: the session sends exactly the preview's outer messages and its tool, and the scripted model answers
  // through the tool under `force`; the call event records the tool and the wrap
  let seen: FakeCall | undefined
  const s = makeSession({
    card,
    rows: () => ({}),
    hat: (id) => (id === wrapHat.id ? wrapHat : undefined),
    model: (phase) => ({
      ...fake((o) => {
        if (phase !== "narrate") return { text: "{}" }
        seen = o
        const tool = o.tools?.find((t) => t.type === "function")
        return { text: "", toolCalls: [{ name: tool!.name, input: { text: "Lanterns sway." } }] }
      }),
      format: "anthropic",
      prefill: false,
      tools: true,
      reasoningBack: true,
      cache: "1h",
      hat: wrapHat.id,
    }),
  })
  const events: Event[] = []
  await Effect.runPromise(
    Stream.runForEach(s.perform({ kind: "greet", greeting: 0 }), (e) => Effect.sync(() => void events.push(e))),
  )
  await Effect.runPromise(
    Stream.runForEach(s.perform({ kind: "advance", parent: NodeId.make(0), input: { text: "Look." } }), (e) =>
      Effect.sync(() => void events.push(e)),
    ),
  )
  assertSdkPrompt(seen!.prompt, pv.wiredMessages ?? pv.messages)
  const sent = seen!.tools?.find((t) => t.type === "function")
  assert.equal(sent?.name, "actual_content")
  assert.equal(sent?.type === "function" && sent.description, d)
  assert.deepEqual(seen!.toolChoice, { type: "tool", toolName: "actual_content" })
  const call = events.find((e) => e.kind === "call" && e.phase === "narrate")
  assert.ok(call?.kind === "call")
  assert.equal(call.deliver, "tool")
  assert.ok(call.wrap)
  assert.deepEqual(call.tool, { name: "actual_content", description: d, param: "Lin's whole reply." })
  assert.deepEqual(call.wrap?.sections, pv.wrap?.sections)
  assert.ok(call.wrap?.traces.every((t) => t.spans.every((sp) => sp.source.rawText === undefined)))
  assert.equal(s.log.nodes.get(NodeId.make(1))?.reply.find((p) => p.type === "text")?.text, "Lanterns sway.")
})

// Pack entries in Prompt Tree preview: explicit title/summary, sections lifecycle, and template rawText on pack sections (#245)
test("Pack entries in Prompt Tree preview: explicit title/summary, sections lifecycle", () => {
  const card: Card = {
    id: CardId.make("pack-sec-preview"),
    title: "Pack Section Preview",

    fiction: [],
    greetings: [{ text: "Opening." }],
    lore: [{ activation: "always", id: "setting", at: "tail", text: "Harbor." }],
    guard: [],
    names: { char: "Marin" },
  }
  const rows: Rows = {
    pack: {
      id: PackId.make("craft"),
      name: "Craft",
      entries: [
        {
          id: "outline",
          title: "叙事总纲 ({{char}})",
          summary: "围绕 {{char}} 的核心节奏规范",
          text: "常驻总纲：观察 {{char}} 的动作。",
          activation: "always",
          sections: [
            { id: "pacing", title: "快节奏切镜", text: "切镜聚焦 {{char}} 的手指细节。" },
            { id: "silence", title: "留白张力", text: "沉默三拍后再接台词。" },
          ],
        },
        { id: "extra", text: "End at dusk.", activation: "always", at: "tail" },
        {
          id: "cinema",
          title: "潜台词调度",
          summary: "用于试探对白",
          text: "潜台词主文。",
          sections: [{ id: "prop", title: "道具借代", text: "借茶杯冷暖写 {{char}} 心绪。" }],
        },
      ],
    },
  }
  const res = as(
    "card",
    previewNarrate({
      card,
      rows,
      connection: { format: "openai-compatible", prefill: true, reasoningBack: true },
      facet: "card",
      input: { text: "Talk." },
      assumedReads: ["pack:craft/outline#pacing", "pack:craft/cinema#prop"],
    }),
  )
  for (const id of ["card:setting", "pack:craft/extra"]) {
    const tail = res.resources.find((r) => r.resourceId === id)!
    assert.equal(tail.residencyStatus, "resident_permanent", id)
  }
  const outlineView = res.resources.find((r) => r.resourceId === "pack:craft/outline")!
  assert.equal(outlineView.title, "叙事总纲 (Marin)")
  assert.equal(outlineView.summary, "围绕 Marin 的核心节奏规范")
  assert.equal(outlineView.residencyStatus, "resident_permanent")
  assert.equal(outlineView.inCatalog, false)
  assert.equal(outlineView.simulatedRead, true)
  assert.deepEqual(
    outlineView.sections.map((s) => [s.resourceId, s.title, s.deliveredThisTurn, s.inCatalog]),
    [
      ["pack:craft/outline#pacing", "快节奏切镜", true, false],
      ["pack:craft/outline#silence", "留白张力", false, true],
    ],
  )
  // Simulating section read on an on_demand pack entry auto-pulls its parent face just like card lore sections
  const cinemaView = res.resources.find((r) => r.resourceId === "pack:craft/cinema")!
  assert.equal(cinemaView.title, "潜台词调度")
  assert.equal(cinemaView.summary, "用于试探对白")
  assert.equal(cinemaView.residencyStatus, "delivered_this_turn")
  assert.equal(cinemaView.sections[0]?.deliveredThisTurn, true)
  const spans = res.traces.flatMap((t) => t.spans)
  const secSpan = spans.find((s) => s.source.resourceId === "pack:craft/outline#pacing")!
  assert.equal(secSpan.source.sectionId, "pacing")
  assert.equal(secSpan.source.path, "entries.outline.sections.pacing")
  assert.equal(secSpan.source.rawText, "切镜聚焦 {{char}} 的手指细节。")
})

const plainOf = (m: Message | undefined): string =>
  !m
    ? ""
    : typeof m.content === "string"
      ? m.content
      : m.content.map((p) => ("text" in p && typeof p.text === "string" ? p.text : "")).join("\n")

// #219 §3: lookup runs only on a turn with input (session.ts `hasInput`), and is not applicable where nothing could be read
test("#219 §3: lookup runs only on a turn with input (session.ts `hasInput`)", () => {
  const card: Card = {
    id: CardId.make("gate-card"),
    title: "Gate",
    fiction: [],
    greetings: [{ text: "Hello." }],
    lore: [{ id: "map", layers: ["The map."], unlock: { all: [] }, offer: { all: [] } }],
    guard: [],
  }
  const connection = { format: "openai-compatible", prefill: true, reasoningBack: true } as const
  const turn: TurnOf = {
    id: NodeId.make(0),
    parent: null,
    input: { text: "" },
    read: [],
    deliveries: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "Hello." }],
    theaters: {},
  }
  const facets = (input: { text: string } | undefined) => [
    as(
      "card",
      previewNarrate({ card, rows: {}, connection, facet: "card", input, assumedReads: ["card:map", "card:nope"] }),
    ),
    as(
      "story",
      previewNarrate({
        card,
        rows: {},
        connection,
        facet: "story",
        storyId: StoryId.make(1),
        nodeId: NodeId.make(0),
        branchHead: NodeId.make(0),
        storyPath: [turn],
        input,
        assumedReads: ["card:map", "card:nope"],
      }),
    ),
  ]
  // With no line the turn recalls nothing on its own (pre-turn.ts `recallable`): a read assumed of its lookup model is
  // refused, as its commit would be
  for (const res of facets(undefined)) {
    assert.equal(res.upstream.lookup.status, "skipped_in_preview", res.facet)
    assert.deepEqual(res.upstream.lookup.assumedReads, [], res.facet)
    assert.deepEqual(
      res.upstream.lookup.rejectedReads.map((r) => r.resourceId),
      ["card:map", "card:nope"],
      res.facet,
    )
  }
  // With one, the assumed reads apply (and still validate access & existence).
  for (const res of facets({ text: "Read the map." })) {
    assert.equal(res.upstream.lookup.status, "simulated_assumed", res.facet)
    assert.deepEqual(res.upstream.lookup.assumedReads, ["card:map"], res.facet)
    assert.deepEqual(
      res.upstream.lookup.rejectedReads.map((r) => r.resourceId),
      ["card:nope"],
      res.facet,
    )
    assert.equal(res.resources.find((r) => r.resourceId === "card:map")!.residencyStatus, "delivered_this_turn")
  }
  // Skill-style entry: player invoke with empty text delivers the parent face and lets lookup drill into its section.
  const skillRes = as(
    "story",
    previewNarrate({
      card: { ...card, lore: [] },
      rows: {
        pack: {
          id: PackId.make("p"),
          name: "Pack",
          entries: [
            {
              id: "skill",
              title: "测试",
              text: "测试正文",
              activation: "on_demand",
              access: { model: true, player: true },
              sections: [{ id: "sec1", title: "测试字段1", text: "子节正文" }],
            },
          ],
        },
      },
      connection,
      facet: "story",
      storyId: StoryId.make(1),
      nodeId: NodeId.make(0),
      branchHead: NodeId.make(0),
      storyPath: [turn],
      input: { text: "", invoke: [ResourceId.make("pack:p/skill")] },
      assumedReads: ["pack:p/skill#sec1"],
    }),
  )
  assert.deepEqual(skillRes.upstream.lookup.assumedReads, ["pack:p/skill#sec1"])
  const skillEntry = skillRes.resources.find((r) => r.resourceId === "pack:p/skill")!
  assert.equal(skillEntry.playerInvoked, true)
  assert.equal(skillEntry.residencyStatus, "delivered_this_turn")
  assert.equal(skillEntry.sections[0]?.deliveredThisTurn, true)

  // Nothing to read: no lore, no pack entries, no recalled product
  const empty = as(
    "card",
    previewNarrate({ card: { ...card, lore: [] }, rows: {}, connection, facet: "card", input: { text: "Hi." } }),
  )
  assert.equal(empty.upstream.lookup.status, "not_applicable")
  // An entry the model can never read (player-only access) leaves nothing either
  const playerOnly = as(
    "card",
    previewNarrate({
      card: { ...card, lore: [{ ...card.lore[0], access: { model: false, player: true } }] },
      rows: {},
      connection,
      facet: "card",
      input: { text: "Hi." },
    }),
  )
  assert.equal(playerOnly.upstream.lookup.status, "not_applicable")
  const sectionCard = {
    ...card,
    lore: [
      {
        ...card.lore[0],
        access: { model: false, player: true },
        sections: [{ id: "dock", text: "Harbor" }],
      },
    ],
  }
  const sectionPreview = (invoke: ResourceId[]) =>
    as(
      "card",
      previewNarrate({
        card: sectionCard,
        rows: {},
        connection,
        facet: "card",
        input: { text: "Read", invoke },
        assumedReads: invoke.length ? ["card:map#dock"] : [],
      }),
    )
  assert.equal(sectionPreview([]).upstream.lookup.status, "skipped_in_preview")
  const invoked = sectionPreview([ResourceId.make("card:map")])
  assert.deepEqual(invoked.upstream.lookup.assumedReads, ["card:map#dock"])
  assert.equal(invoked.upstream.lookup.status, "simulated_assumed")
  // A locked entry is still readable some day: lookup applies
  const locked = as(
    "card",
    previewNarrate({
      card: {
        ...card,
        state: {
          schema: { type: "object", properties: { hp: { type: "integer" } }, required: ["hp"] },
          initial: { hp: 0 },
        },
        lore: [{ ...card.lore[0], unlock: { all: [{ path: "hp", op: "gte", value: 99 }] } }],
      },
      rows: {},
      connection,
      facet: "card",
    }),
  )
  assert.equal(locked.upstream.lookup.status, "skipped_in_preview")
  assert.deepEqual(locked.upstream.lookup.readableIds, [])

  // The "Player note:" line is a harness line: no raw template beside it
  const noted = previewNarrate({
    card,
    rows: {},
    connection,
    facet: "card",
    input: { text: "Hi.", note: "Keep it short." },
  })
  const noteSpan = noted.traces
    .flatMap((t) => t.spans.map((s) => ({ s, text: plainOf(noted.messages[t.index]).slice(s.start, s.end) })))
    .find(({ text }) => text === "Player note: Keep it short.")!
  assert.equal(noteSpan.s.source.label, "direction")
  assert.equal(noteSpan.s.source.rawText, undefined)

  // Turns before the last passage boundary: one row, the request's history starts at the boundary
  const pathOf = (cut: boolean) =>
    [0, 1, 2, 3].map((id): TurnOf => ({
      ...turn,
      id: NodeId.make(id),
      parent: id ? NodeId.make(id - 1) : null,
      input: { text: id ? `Line ${id}` : "" },
      reply: [{ type: "text", text: `Prose ${id}.` }],
      ...(cut && id === 2 && { boundary: true }),
    }))
  const story = (storyPath: readonly TurnOf[]) =>
    as(
      "story",
      previewNarrate({
        card,
        rows: {},
        connection,
        facet: "story",
        storyId: StoryId.make(1),
        nodeId: storyPath.at(-1)!.id,
        branchHead: storyPath.at(-1)!.id,
        storyPath,
      }),
    )
  const crossed = story(pathOf(true))
  const earlier = crossed.omitted.filter((o) => o.reason === "earlier_passage")
  assert.deepEqual(earlier, [
    {
      category: "turn",
      id: "turns-0-1",
      label: "#0–#1",
      reason: "earlier_passage",
      earlierPassage: { turns: 2, boundary: 2 },
      source: { kind: "story", label: "#0–#1" },
    },
  ])
  assert.ok(!crossed.messages.some((m) => plainOf(m).includes("Prose 1.")))
  assert.ok(crossed.messages.some((m) => plainOf(m).includes("Prose 2.")))
  assert.ok(!story(pathOf(false)).omitted.some((o) => o.reason === "earlier_passage"))
})

// Unselected mutually-exclusive palette entries are excluded from `omitted`, while standalone disabled pack entries stay.
test("Unselected mutually-exclusive palette entries are excluded from `omitted`", () => {
  const card: Card = {
    id: CardId.make("palette-omit-card"),
    title: "Palette Test",
    fiction: [],
    greetings: [{ text: "Hi." }],
    lore: [],
    guard: [],
  }
  const res = as(
    "card",
    previewNarrate({
      card,
      rows: {
        pack: {
          id: PackId.make("p1"),
          name: "Pack",
          entries: [
            { id: "pov-1", title: "第一人称", text: "第一人称叙事。", tag: "perspective", enabled: false },
            { id: "pov-2", title: "第二人称", text: "第二人称叙事。", tag: "perspective", enabled: true },
            { id: "solo-off", title: "手动关闭条目", text: "不会进入。", enabled: false },
          ],
        },
      },
      connection: { format: "openai-compatible", prefill: true, reasoningBack: true },
      facet: "card",
    }),
  )
  assert.ok(!res.omitted.some((o) => o.id === "pov-1"))
  assert.ok(res.omitted.some((o) => o.category === "entry" && o.id === "solo-off" && o.reason === "disabled"))
})
