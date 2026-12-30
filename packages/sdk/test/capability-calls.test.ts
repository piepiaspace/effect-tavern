// Every capability through its plain call, as an SDK caller holds it: JSON in, a fake model, JSON out. The world's
// storybook and the cue divert, the field card.logic owns, and the off-stage documents the prompt compiler gives.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeDecision, fakeText, type FakeCall, type FakeReply, type Message } from "@effect-tavern/provider"
import {
  consolidateDream,
  createContextEngine,
  inMemoryContextPort,
  lookup,
  type MemoryStorePort,
} from "@effect-tavern/sdk/context"
import type { DecisionSpec } from "@effect-tavern/sdk"
import { narrate } from "@effect-tavern/sdk/narrate"
import { compileOffstagePrompt, type OffstageCompileInput } from "@effect-tavern/sdk/prompt"
import { divert, record, theater } from "@effect-tavern/sdk/record"
import { act, patch, story } from "@effect-tavern/sdk/world"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { DREAM_AGENT } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { lint } from "@effect-tavern/runtime/src/lint.ts"
import { compileState } from "@effect-tavern/runtime/src/state.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { refusal, sandbox } from "./support.ts"

const said = (call: FakeCall) => call.prompt.map(fakeText).join("\n")
/** A document's text, as `said` reads what reached the model. */
const textOf = (messages: readonly Message[]) =>
  messages
    .map((m) =>
      typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join(""),
    )
    .join("\n")
const stateSpec = {
  schema: { type: "object", properties: { hp: { type: "integer", minimum: 0 } }, required: ["hp"] },
  initial: { hp: 3 },
}
const scene = { kind: "prose" as const, prose: "A blade bites into her arm.", playerLine: "Parry." }

test("narrate tells the scene from a card and a line", async () => {
  const out = await narrate({
    card: chat,
    input: { text: "Look around." },
    model: fake((o) => {
      assert.match(said(o), /Look around\./)
      return { text: "Rain on the glass." }
    }),
  })
  assert.equal(out.kind, "prose")
  assert.equal(
    out.kind === "prose" && out.parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
    "Rain on the glass.",
  )
})

test("record bakes the model's draft into patches; card code as source runs in the caller's sandbox", async () => {
  const draft = { state: { hp: 1 }, events: ["hurt"] }
  const model = fake((o) => {
    assert.match(said(o), /A blade bites/)
    assert.ok(o.tools?.some((t) => t.name === "commit"))
    return { text: "", toolCalls: [{ name: "commit", input: draft }] }
  })
  const input = { stateSpec, priorState: { hp: 3 }, scene }
  assert.deepEqual(await record({ ...input, model }), {
    patches: [{ op: "replace", path: "/hp", value: 1 }],
    events: ["hurt"],
  })
  const logic = "export function normalize(next) { return { ...next, hp: Math.max(next.hp, 2) } }"
  const direct = { ...fake(() => ({ text: JSON.stringify(draft) })), tools: false }
  assert.deepEqual((await record({ ...input, logic, model: direct, sandbox })).patches, [
    { op: "replace", path: "/hp", value: 2 },
  ])
  assert.equal((await refusal(record({ ...input, logic, model }))).code, "sandbox-fault")
})

test("record runs in Code Mode for an outside caller as for a story: a card's normalize, a sandbox, a model with tools", async () => {
  const logic = "export function normalize(next) { return { ...next, hp: Math.max(next.hp, 2) } }"
  let read: string | undefined
  const model = fake((o): FakeReply => {
    assert.ok(o.tools?.some((t) => t.type === "function" && t.name === "code_run"))
    read = said(o)
    const code =
      "const s = structuredClone(host.state.get()); s.hp = 0; return { kind: 'commit', value: { state: s, events: ['hurt'] } }"
    return { text: "", toolCalls: [{ name: "code_run", input: { code } }] }
  })
  const out = await record({ execution: "agent", stateSpec, priorState: { hp: 3 }, scene, logic, model, sandbox })
  assert.match(read!, /A blade bites/)
  // the card's normalize bakes what the code wrote, as it does a draft
  assert.deepEqual(out, { patches: [{ op: "replace", path: "/hp", value: 2 }], events: ["hurt"] })
})

test("theater asks for product work on the record slot and rejects a role without that contract", async () => {
  const letter = { id: ProductId.make("letter"), text: "A short letter she writes after it." }
  const input = { scene, mode: "demand" as const, context: { state: {} } }
  const reply = { letter: "Dear brother, I am hurt." }
  const routes: unknown[] = []
  const model = (slot: string, task?: string, agentRef?: string) => {
    routes.push([slot, task, agentRef])
    return fake((o) => {
      assert.match(said(o), /A short letter/)
      return { text: JSON.stringify(reply) }
    })
  }
  assert.deepEqual(await theater({ ...input, theater: letter, model }), reply)
  const sweep = { ...letter, agentRef: "builtin:sweep" }
  assert.deepEqual(await theater({ ...input, theater: sweep, model }), reply)
  const invalid = { ...input, theater: { ...letter, agentRef: "builtin:narrator" } }
  const preview = await refusal(() => compileOffstagePrompt({ stage: "theater", input: invalid }))
  const live = await refusal(theater({ ...invalid, model }))
  assert.deepEqual([preview.code, live.code], ["rejected", "rejected"])
  assert.deepEqual(routes, [
    ["record", "product", "builtin:worldkeeper"],
    ["record", "product", "builtin:sweep"],
  ])
})

const lore = (id: string, body: string): Card["lore"][number] => ({
  id,
  title: body,
  layers: [body],
  unlock: { all: [] },
  offer: { any: [] },
})

test("standalone lookup stands at the state the caller says: a gate's offer reads it", async () => {
  const gate = { ...lore("gate", "A gate."), layers: ["A gate.", "Behind it, the well."] }
  const card = {
    ...chat,
    state: {
      schema: { type: "object", properties: { door: { type: "string" } }, required: ["door"] },
      initial: { door: "shut" },
    },
    lore: [{ ...gate, offer: { all: [{ path: "door", is: "open" }] } }],
    theaters: [],
  }
  const model = fake(() => ({ text: JSON.stringify({ deliver: [] }) }))
  const call = { card, turns: [{ id: 0, prose: "The square." }], input: { text: "look" }, model }
  const deepest = (out: { disclosures: readonly { layer: number }[] }) =>
    Math.max(0, ...out.disclosures.map((d) => d.layer))
  assert.equal(deepest(await lookup(call)), 0)
  assert.equal(deepest(await lookup({ ...call, state: { door: "open" } })), 2)
})

test("standalone lookup accepts a decision service without an explicit model id", async () => {
  let decisionBody = ""
  let lookupCalls = 0
  const decision: DecisionSpec = {
    driver: "google",
    key: "decision-secret",
    fetch: async (_input, init) => {
      decisionBody = typeof init?.body === "string" ? init.body : ""
      return Response.json({ answers: { q0: { type: "noul", noul: 0.95, confidence: 0.95 } } })
    },
  }
  const card = { ...chat, lore: [lore("archive", "The archive contains the ferry tolls.")], theaters: [] }
  const out = await lookup({
    card,
    turns: [{ id: 0, prose: "A keeper waits at the gate." }],
    input: { text: "Ask about the tolls." },
    model: fake(() => {
      lookupCalls++
      return { text: JSON.stringify({ deliver: [] }) }
    }),
    decision,
  })
  assert.match(decisionBody, /gemini-decision-1/)
  assert.deepEqual(
    out.deliveries.map((item) => item.resourceId),
    ["card:archive"],
  )
  assert.equal(lookupCalls, 0)
})

test("standalone lookup reads the catalog in Code Mode when the caller provides a sandbox", async () => {
  // more units than a catalog lists whole: the lookup model searches it in the sandbox
  const filler = Array.from({ length: 257 }, (_, i) => lore(`filler${i}`, "Filler."))
  const card = { ...chat, lore: [lore("a", "A points to the well."), lore("b", "B."), ...filler], theaters: [] }
  let n = 0
  const model = fake((o): FakeReply => {
    if (n++ === 0) {
      assert.ok(o.tools?.some((t) => t.type === "function" && t.name === "code_run"))
      return { text: "", toolCalls: [{ name: "code_run", input: { code: 'return await host.lore.search("well")' } }] }
    }
    assert.match(JSON.stringify(o.prompt.filter((m) => m.role === "tool")), /card:a/)
    return { text: "", toolCalls: [{ name: "commit", input: { deliver: ["card:a"] } }] }
  })
  const out = await lookup({
    execution: "agent",
    card,
    turns: [{ id: 0, prose: "The square is empty." }],
    input: { text: "the well" },
    model,
    sandbox,
  })
  assert.equal(n, 2)
  assert.deepEqual(
    out.deliveries.map((d) => d.resourceId),
    ["card:a"],
  )
})

test("standalone dream keeps notes through the sandbox, and a store decodes what it saves", async () => {
  const turns = [
    { id: 0, input: "", prose: "Fog over the harbour." },
    { id: 1, input: "Ask the captain.", prose: "The captain lies about the cargo." },
  ]
  const out = await consolidateDream({
    execution: "agent",
    turns,
    model: fake((o): FakeReply => {
      assert.ok(o.prompt.some((m) => fakeText(m).includes(DREAM_AGENT)))
      const notes = [{ key: "人物/船长", summary: "a liar", body: "He lied about the cargo.", turnRefs: [1] }]
      return { text: "", toolCalls: [{ name: "commit", input: { notes } }] }
    }),
    sandbox,
  })
  assert.equal(out.anchor, 1)
  assert.deepEqual(
    out.ops.map((op) => op.op === "upsert" && [op.note.key, out.bodies[op.note.bodyHash]]),
    [["人物/船长", "He lied about the cargo."]],
  )
  const store = inMemoryContextPort(turns)
  const saved = JSON.parse(JSON.stringify(store.toJSON()))
  assert.deepEqual(inMemoryContextPort(saved).toJSON(), store.toJSON())
  assert.throws(() => inMemoryContextPort({ ...saved, nodes: [{ id: "x" }] }))
})

const book = {
  knots: [
    {
      id: "duel",
      kind: "start" as const,
      title: "The duel",
      brief: "Steel in the yard.",
      pipeline: { theater: false },
      diverts: [
        { to: "fallen", when: { path: "state.hp", op: "lte" as const, value: 0 } },
        { to: "flight", cue: "she runs from the fight" },
      ],
    },
    { id: "crowd", kind: "start" as const, title: "The crowd", brief: "They watch.", pipeline: { theater: true } },
    { id: "fallen", kind: "end" as const, title: "Fallen", brief: "She lies still." },
    { id: "flight", kind: "end" as const, title: "Flight", brief: "She is gone." },
  ],
}

test("the world settles a storybook with no model: pure diverts, the knots' switches and their conflict, the cues", async () => {
  const at = story({ stateSpec, storybook: book, state: { hp: 3 } })
  assert.deepEqual(at.activeKnots, ["duel", "crowd"])
  assert.deepEqual(
    at.knots.map((k) => [k.id, k.standing, k.read]),
    [
      ["duel", "start", true],
      ["crowd", "start", true],
      ["fallen", "unreached", false],
      ["flight", "unreached", false],
    ],
  )
  assert.deepEqual(at.conflicts, [{ stage: "theater", left: "crowd", right: "duel" }])
  assert.deepEqual(
    at.cues.map((c) => [c.from, c.to, c.cue]),
    [["duel", "flight", "she runs from the fight"]],
  )
  assert.deepEqual(story({ stateSpec, storybook: book, activeKnots: ["duel"], state: { hp: 0 } }).activeKnots, [
    "fallen",
  ])
  // an act that leaves hp at 0 settles the pure divert, and what it tells of itself comes back
  const logic =
    'export function act(state, action) { return { state: { ...state, hp: 0 }, events: ["struck"], narrative: "A last blow." } }'
  const out = act({
    stateSpec,
    logic,
    state: { hp: 3 },
    action: { type: "strike" },
    node: 0,
    storybook: book,
    activeKnots: ["duel"],
    sandbox,
  })
  assert.deepEqual(
    [out.state, out.events, out.narrative, out.activeKnots],
    [{ hp: 0 }, ["struck"], ["A last blow."], ["fallen"]],
  )
})

test("a cue divert fires only on the decision model's clear yes over the scene", async () => {
  const yes = (p: number) =>
    fakeDecision(({ questions }) =>
      Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "boolean" as const, probability: p }])),
    )
  const input = {
    storybook: book,
    activeKnots: ["duel"],
    scene: { kind: "prose" as const, prose: "She drops the sword and runs for the gate." },
    context: { state: { hp: 3 } },
  }
  const model = fake(() => assert.fail("a divert asks only the decision model"))
  assert.deepEqual(await divert({ ...input, model, decision: yes(0.95) }), {
    activeKnots: ["flight"],
    fired: ["duel:1"],
  })
  assert.deepEqual(await divert({ ...input, model, decision: yes(0.4) }), { activeKnots: ["duel"], fired: [] })
})

test('a field marked "x-authority": "logic" is card.logic\'s alone: record never writes it, a player\'s edit is refused', async () => {
  const owned = {
    schema: {
      type: "object",
      properties: {
        hp: { type: "integer", minimum: 0 },
        deck: { type: "array", items: { type: "string" }, "x-authority": "logic" },
      },
      required: ["hp", "deck"],
    },
    initial: { hp: 3, deck: ["ace", "king"] },
  }
  const compiled = compileState(owned)
  assert.equal(compiled.resolvePointer("/deck")?.annotations.authority, "logic")
  assert.match(compiled.tsSignature, /deck.*@x-authority logic/s)
  // record reads it, and is offered no way to write it: a draft that names it anyway writes only the rest
  let schema = ""
  const writes = fake((o) => {
    assert.match(said(o), /ace/)
    schema = JSON.stringify(o.tools ?? o.responseFormat ?? "")
    return { text: JSON.stringify({ state: { hp: 2, deck: [] } }) }
  })
  const out = await record({ execution: "direct", stateSpec: owned, priorState: owned.initial, scene, model: writes })
  assert.deepEqual(out.patches, [{ op: "replace", path: "/hp", value: 2 }])
  assert.ok(schema.includes("hp") && !schema.includes("deck"), schema)
  const rejected = await refusal(() =>
    patch({ stateSpec: owned, state: owned.initial, patches: [{ op: "replace", path: "/deck", value: [] }] }),
  )
  assert.equal(rejected.code, "rejected")
  assert.match(rejected.message, /deck.*card\.logic alone/)
  assert.deepEqual(
    patch({ stateSpec: owned, state: owned.initial, patches: [{ op: "replace", path: "/hp", value: 1 }] }).state,
    { hp: 1, deck: ["ace", "king"] },
  )
  // card.logic itself writes it
  const draw = "export function act(state) { return { state: { ...state, deck: state.deck.slice(1) } } }"
  const drawn = act({ stateSpec: owned, logic: draw, state: owned.initial, action: { type: "draw" }, node: 0, sandbox })
  assert.deepEqual(drawn.state, { hp: 3, deck: ["king"] })
  // a card with no code to write it is told so
  assert.deepEqual(
    lint({ ...chat, state: owned })
      .filter((d) => d.rule === "logic-owned-unwritten")
      .map((d) => d.path),
    ["state.schema.properties.deck"],
  )
})

test('"x-hidden" is who sees, "x-authority" who writes: record writes a hidden field, and never one marked both', async () => {
  const spec = {
    schema: {
      type: "object",
      properties: {
        hp: { type: "integer" },
        // a route switch the prose decides: kept from the player and the narrator, written by record
        route: { type: "string", "x-hidden": true },
        // a mechanism's secret: kept from them, and written by card.logic alone
        fate: { type: "string", "x-hidden": true, "x-authority": "logic" },
      },
      required: ["hp", "route", "fate"],
    },
    initial: { hp: 3, route: "unmarked", fate: "sealed" },
  }
  const compiled = compileState(spec)
  // neither reaches the narrator's state, nor the player's
  assert.deepEqual(compiled.visibleState(spec.initial), { hp: 3 })
  assert.match(compiled.tsSignature, /route: string; \/\/ @x-hidden \(never shown to the player or the narrator/)
  assert.match(compiled.tsSignature, /fate: string; \/\/ @x-hidden .* \| @x-authority logic/)
  // Record sees neither previous value, but can still set the hidden field it owns.
  let schema = ""
  const model = fake((o) => {
    assert.doesNotMatch(said(o), /unmarked|sealed/)
    schema = JSON.stringify(o.tools ?? o.responseFormat ?? "")
    return { text: JSON.stringify({ state: { route: "dark", fate: "open" } }) }
  })
  const out = await record({ execution: "direct", stateSpec: spec, priorState: spec.initial, scene, model })
  assert.deepEqual(out.patches, [{ op: "replace", path: "/route", value: "dark" }])
  assert.ok(schema.includes("route") && !schema.includes("fate"), schema)
  // the player's edit: the hidden field is theirs to set, the one marked both is refused
  assert.deepEqual(
    patch({ stateSpec: spec, state: spec.initial, patches: [{ op: "replace", path: "/route", value: "light" }] }).state,
    { hp: 3, route: "light", fate: "sealed" },
  )
  const refused = await refusal(() =>
    patch({ stateSpec: spec, state: spec.initial, patches: [{ op: "replace", path: "/fate", value: "open" }] }),
  )
  assert.match(refused.message, /fate.*card\.logic alone/)
})

test("the prompt compiler gives the document a stage would send, from that stage's own input, with no model", async () => {
  const input = { stateSpec, priorState: { hp: 3 }, scene }
  for (const tools of [true, false]) {
    const preview = compileOffstagePrompt({ stage: "record", input, wire: { tools } })
    const sent: string[] = []
    const model = fake((o) => {
      sent.push(said(o))
      return tools ? { text: "", toolCalls: [{ name: "commit", input: {} }] } : { text: "{}" }
    })
    await record({ ...input, model: { ...model, tools } })
    assert.deepEqual(sent, [textOf(preview.messages)])
  }
  const direct = { ...input, execution: "direct" as const }
  const compiled = compileOffstagePrompt({ stage: "record", input: direct })
  assert.equal(compiled.slot, "record")
  assert.deepEqual(compileOffstagePrompt({ stage: "record", input, wire: { tools: false } }), compiled)
  // Normalization and a sandbox do not change the declared execution mode.
  const coded = { ...direct, logic: "export function normalize(state) { return state }" }
  assert.deepEqual(compileOffstagePrompt({ stage: "record", input: coded }), compiled)
  assert.deepEqual(compileOffstagePrompt({ stage: "record", input: coded, sandbox }), compiled)
  assert.notDeepEqual(
    compileOffstagePrompt({ stage: "record", input: { ...coded, execution: "agent" }, wire: { tools: true }, sandbox }),
    compiled,
  )
  const polished = compileOffstagePrompt({
    stage: "polish",
    input: { prose: `${"雨".repeat(240)}。他的指节攥得发白。`, lexicon: [{ id: "k", pattern: "指节.{0,18}?白" }] },
  })
  assert.equal(polished.slot, "polish")
  assert.match(textOf(polished.messages), /指节攥得发白/)
  assert.equal(polished.skipped, undefined)
})

test("the prompt compiler explains each silent stage without a model", () => {
  const skipped = (call: OffstageCompileInput, why: RegExp) => {
    const out = compileOffstagePrompt(call)
    assert.deepEqual(out.messages, [])
    assert.equal(out.slot, undefined)
    assert.match(out.skipped ?? "", why)
  }
  skipped({ stage: "polish", input: { prose: "Calm." } }, /5 characters.*minLength.*200/)
  skipped({ stage: "polish", input: { prose: "Calm.", minLength: 6 } }, /5 characters.*minLength.*6/)
  skipped({ stage: "polish", input: { prose: "Calm.", minLength: 0, polish: { echo: false } } }, /Echo is disabled/)
  skipped(
    { stage: "polish", input: { prose: "Calm.", minLength: 0, recentProse: ["a", "b", "c"] } },
    /No lexicon or echo targets/,
  )
  skipped(
    { stage: "polish", input: { prose: "Calm.", minLength: 5, guard: ["No rain"] } },
    /lexicon.*3 scenes.*decision model/,
  )
  skipped(
    {
      stage: "record",
      input: {
        stateSpec: { schema: { type: "object", properties: {}, additionalProperties: false }, initial: {} },
        priorState: {},
        scene,
      },
    },
    /no fields/,
  )
  const card = { ...chat, lore: [] }
  skipped({ stage: "lookup", input: { card, input: { text: "" } } }, /no player line/)
  skipped({ stage: "lookup", input: { card, input: { text: "look" } } }, /No entry.*note/)
  const theater = {
    id: ProductId.make("letter"),
    text: "Write a letter.",
    when: { path: "door", is: "open" },
    inputPhase: "postState" as const,
  }
  const input = { scene, mode: "auto" as const, context: { state: { door: "shut" } }, theater }
  skipped({ stage: "theater", input }, /when is false.*door = open/)
  assert.equal(compileOffstagePrompt({ stage: "theater", input: { ...input, mode: "demand" } }).slot, "record")
  const schema = { type: "object", properties: { face: { type: "string", "x-catalog": "faces" } }, required: ["face"] }
  skipped(
    {
      stage: "theater",
      input: { ...input, mode: "demand", theater: { ...theater, schema }, catalogs: [{ id: "faces", items: [] }] },
    },
    /catalog field has no open item/,
  )
})

test("a mark on an object covers the fields declared under it", async () => {
  const spec = {
    schema: {
      type: "object",
      properties: {
        dice: {
          type: "object",
          "x-authority": "logic",
          properties: { last: { type: "integer" }, count: { type: "integer" } },
          required: ["last", "count"],
        },
      },
      required: ["dice"],
    },
    initial: { dice: { last: 1, count: 0 } },
  }
  const refused = await refusal(() =>
    patch({ stateSpec: spec, state: spec.initial, patches: [{ op: "replace", path: "/dice/count", value: 3 }] }),
  )
  assert.match(refused.message, /card\.logic alone/)
})

test("a context engine writes a dream's notes back to a store that answers later", async () => {
  const turns = [
    { id: 0, input: "", prose: "Fog over the harbour." },
    { id: 1, input: "Ask the captain.", prose: "The captain lies about the cargo." },
  ]
  const store = inMemoryContextPort(turns)
  // an app's own store, its database answering as promises
  const later = <A>(a: A) => new Promise<A>((resolve) => setTimeout(() => resolve(a), 1))
  const port: MemoryStorePort = {
    readBranch: (anchor) => later(store.readBranch(anchor)),
    readNotes: (anchor) => later(store.readNotes(anchor)),
    readNoteBodies: (hashes) => later(store.readNoteBodies(hashes)),
    commitNotes: (anchor, delta) => later(store.commitNotes(anchor, delta)),
  }
  const engine = createContextEngine({
    port,
    sandbox,
    model: fake((): FakeReply => {
      const notes = [{ key: "人物/船长", summary: "a liar", body: "He lied about the cargo.", turnRefs: [1] }]
      return { text: "", toolCalls: [{ name: "commit", input: { notes } }] }
    }),
  })
  assert.equal((await engine.consolidate(1, { execution: "agent" })).anchor, 1)
  const notes = [...store.readNotes(1).values()]
  assert.deepEqual(
    notes.map((n) => n.key),
    ["人物/船长"],
  )
  assert.equal(store.readNoteBodies(notes.map((n) => n.bodyHash)).get(notes[0].bodyHash), "He lied about the cargo.")
  assert.ok(store.readBranch(1).at(-1)!.dreamt, "the branch reads as kept, from the store")
})
