import { test } from "vite-plus/test"
import { NodeId, ResourceId } from "../src/ids.ts"
// Tests for src/derived.ts: the facts code folds along a path, over hand-written Turns on the self-check card. No model,
// no session: the gate's counters and floors, the readable list, and the fold boundary asserted directly.
import assert from "node:assert/strict"
import { assemble, prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { holds } from "../src/cond.ts"
import { windowBudget, type WindowBudget } from "../src/budget.ts"
import { derivedFor, makeDerived, makeTurnMemoCore } from "../src/derived.ts"
import * as Log from "../src/log.ts"
import { lastNode, narratorMessages, projectModelTranscript } from "../src/projection.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import { prepareSandbox } from "../src/sandbox/index.ts"
import { full } from "./cards/index.ts"

const sandbox = await prepareSandbox(
  await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer(),
)

type Turn = TurnOf
// No ceiling unless a test brings one: the window keeps the whole epoch.
const derivedOf = (card: Card, budget: () => WindowBudget = () => ({ ...windowBudget(), stride: 1 })) => {
  const A = assemble(prepareCard(card, 0, undefined, { preparePure: sandbox.preparePure }), {})
  return makeDerived(() => A, budget)
}
let next = 0
/** A turn appended to `path`, returning the longer path. */
const add = (path: readonly Turn[], t: Partial<Turn> = {}): Turn[] => [
  ...path,
  {
    deliveries: [],
    id: NodeId.make(next++),
    parent: path.at(-1)?.id ?? null,
    input: { text: "wait" },
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: `PROSE#${next}` }],
    theaters: {},
    ...t,
  },
]
const none = { events: [], before: [] }

// ───────── Derived lore counters in the window (§8 item 4) ─────────
// A recurring entry: offered when it has not reached the narrator for two turns and has been shown fewer than twice.
// Never shown counts as Infinity, so it opens on the first turn; shown there, it waits one turn, then opens again.
test("Derived lore counters in the window (§8 item 4) A recurring entry", () => {
  const echo = {
    id: "echo",
    layers: ["E1", "E2", "E3"],
    unlock: { all: [] },
    offer: {
      all: [
        { path: "lore.echo.since", op: "gte", value: 2 },
        { path: "lore.echo.shown", op: "lt", value: 2 },
      ],
    },
  } as const
  const D = derivedOf({ ...full, lore: [...full.lore, echo] })
  const gate = (path: readonly Turn[]) => D.at(path).gate({ state: D.at(path).state, ...none })
  const counters = (path: readonly Turn[]) => (D.at(path).gated().lore as Record<string, unknown>).echo
  // the first turn: never shown, so the window opens one layer past the floor, and the layer under it is read
  assert.deepEqual(counters([]), { since: Infinity, shown: 0, floor: 1 })
  const g0 = gate([])
  assert.deepEqual(
    [g0.offered, g0.disclosures],
    [
      [{ id: "echo", layer: 2 }],
      [
        { id: "echo", layer: 1 },
        { id: "echo", layer: 2 },
      ],
    ],
  )
  const a = add([], { read: g0.disclosures })
  assert.deepEqual([counters(a), gate(a).offered], [{ since: 1, shown: 1, floor: 1 }, []]) // since = 1
  const b = add(a)
  assert.deepEqual([counters(b), gate(b).offered], [{ since: 2, shown: 1, floor: 1 }, [{ id: "echo", layer: 3 }]])
  // shown twice: the window never opens again
  const c = add(add(add(b, { read: [{ id: "echo", layer: 3 }] })))
  assert.deepEqual([counters(c), gate(c).offered], [{ since: 3, shown: 2, floor: 1 }, []])
})

test("Unlock is shared by model resources and player catalog, while permissions are independent", () => {
  const D = derivedOf({ ...full, lore: full.lore.map((e) => ({ ...e, access: { model: true, player: true } })) })
  const bond = (value: number) => ({
    record: { patches: [{ op: "replace" as const, path: "/bond", value }], events: [] },
  })
  const a = add(add([], bond(4)), bond(8))
  const b = add(a, bond(3))
  assert.equal((D.at(b).state as { bond: number }).bond, 3)
  assert.equal((D.at(add([], bond(4))).gated().lore as Record<string, { floor: number }>).li.floor, 1)
  // the floor is a high-water mark: bond fell back under 8, layer 2 stays unlocked
  assert.equal((D.at(b).gated().lore as Record<string, { floor: number }>).li.floor, 2)
  assert.ok(
    D.at(b)
      .resources()
      .find((r) => r.resourceId === "card:li")!
      .text.includes(full.lore.find((e) => e.id === "li")!.layers![1]),
  )
})

test("Settlements are shared by every read of one path; an amended ancestor refolds only its own branch", () => {
  const { over: _over, heading: _heading, ...rest } = full
  const card: Card = {
    ...rest,
    lore: [],
    fiction: [],
    state: {
      schema: {
        type: "object",
        properties: { scene: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"] } },
        required: ["scene"],
      },
      initial: { scene: { open: true } },
    },
  }
  const D = derivedOf(card)
  const open = (value: boolean) => ({
    record: { patches: [{ op: "replace" as const, path: "/scene/open", value }], events: [] },
  })
  const parent = add([], open(true))
  const path = add(parent)
  assert.deepEqual(D.at(path).state, { scene: { open: true } })
  // the same state object, not an equal one: reads of the same path reuse the settlement
  assert.equal(D.at(path).state, D.at(path).state)
  assert.equal(D.at(path).node().state, D.at(path).context().state)
  const amended = { ...parent[0], ...open(false) }
  assert.deepEqual(D.at([amended, path[1]]).context().state, { scene: { open: false } })
  assert.deepEqual(D.at(path).context().state, { scene: { open: true } }) // original branch still correct
  const adjusted = { ...path[1], amendments: [{ kind: "setField" as const, patches: open(false).record.patches }] }
  assert.deepEqual(D.at([parent[0], adjusted]).context().state, { scene: { open: false } })
  assert.deepEqual(D.at(path).context().state, { scene: { open: true } })
})

test("The history and residency read one window over the same immutable branch", () => {
  let ceiling = 0
  const d = derivedOf({ ...full, lore: [] }, () => ({ ...windowBudget(), ceiling, stride: 1 }))
  let path: Turn[] = []
  for (let i = 0; i < 4; i++) {
    path = add(path, {
      input: { text: i === 2 ? "" : String(i) },
      record: { patches: [], events: ["T" + i, "D" + i] },
      deliveries: [
        {
          resourceId: ResourceId.make("card:" + i),
          revision: "1",
          title: "Title",
          text: String(i),
          source: "card",
          residency: "window",
        },
      ],
    })
  }
  const view = () => d.at(path)
  /** The history the baseline request carries: the entries after the window's cut. */
  const history = () => {
    const { absolute } = view().window()
    const kept = entries.filter((e) => path.findIndex((t) => t.id === lastNode(e)) >= absolute)
    return narratorMessages(kept)
  }
  const entries = projectModelTranscript(path)
  const from = (i: number) => entries.slice(i).reduce((s, e) => s + e.tokens, 0)
  // turn 2 has no user input, so no window opens on it: room for turns 2 and 3 keeps turn 3 alone
  ceiling = from(2)
  assert.equal(view().window().view.cut.outside, 3)
  assert.deepEqual(
    history().map((m) => m.role),
    ["user", "assistant"],
  )
  ceiling = from(1)
  assert.equal(view().window().view.cut.outside, 1)
  assert.deepEqual(view().window(), view().window())
  assert.deepEqual(
    history().map((m) => m.role),
    ["user", "assistant", "assistant", "user", "assistant"],
  )
  assert.equal(history()[0]?.text, "1")
  assert.deepEqual(
    view()
      .resident()
      .map((d) => d.resourceId),
    [],
  )
})

test("derived values follow a card's own logic", () => {
  const card: Card = {
    ...full,
    lore: [],
    fiction: [],
    over: undefined,
    heading: undefined,
    state: {
      schema: {
        type: "object",
        properties: {
          bag: {
            type: "object",
            additionalProperties: { type: "object", properties: { mass: { type: "integer" } }, required: ["mass"] },
          },
        },
        required: ["bag"],
      },
      initial: { bag: { key: { mass: 2 }, stone: { mass: 5 } } },
    },
    logic: [
      "export function derive(state) {",
      "  const items = Object.entries(state.bag)",
      "  return {",
      "    total: items.reduce((s, [, v]) => s + v.mass, 0),",
      "    heavy: items.filter(([, v]) => v.mass >= 4).length,",
      '    hasKey: items.some(([k]) => k === "key"),',
      "  }",
      "}",
    ].join("\n"),
  }
  const d = derivedOf(card)
  assert.deepEqual(d.at([]).context().derived, { total: 7, heavy: 1, hasKey: true })
  const empty = add([], {
    record: { patches: ["key", "stone"].map((id) => ({ op: "remove" as const, path: "/bag/" + id })), events: [] },
  })
  assert.deepEqual(d.at(empty).context().derived, { total: 0, heavy: 0, hasKey: false })
  assert.deepEqual(d.at(empty).node().derived, { total: 0, heavy: 0, hasKey: false })
  // a Cond reads the derived view by its namespace
  assert.ok(holds({ path: "derived.hasKey", is: true }, d.at([]).context()))
  assert.ok(holds({ path: "/derived/total", op: "lt", value: 1 }, d.at(empty).context()))
})

// A passage's opening lands first, then the record's patch, then the player's correction; the events a gate of its own
// could not read (\`post\`) wait for the next turn.
test("An opening settles before the record's patches and the player's correction last", () => {
  const D = derivedOf({
    ...full,
    lore: [],
    fiction: [],
    over: undefined,
    heading: undefined,
    state: {
      schema: {
        type: "object",
        properties: {
          bag: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { charges: { type: "integer" } },
              required: ["charges"],
            },
          },
        },
        required: ["bag"],
      },
      initial: { bag: {} },
    },
  })
  const turn = {
    input: { text: "" },
    pre: {
      patches: [
        { op: "add" as const, path: "/bag/key", value: { charges: 3 } },
        { op: "replace" as const, path: "/bag/key/charges", value: 2 },
      ],
      events: ["opened"],
    },
    record: { patches: [{ op: "replace" as const, path: "/bag/key/charges", value: 1 }], events: ["spent"] },
    amendments: [{ kind: "setField" as const, patches: [{ op: "remove" as const, path: "/bag/key" }] }],
  }
  const node = D.at(add([], turn))
  assert.deepEqual((node.pre as { bag: unknown }).bag, { key: { charges: 2 } })
  assert.deepEqual((node.context().state as { bag: unknown }).bag, {})
  assert.deepEqual(node.node().events, ["opened", "spent"])
  assert.deepEqual(node.post, ["opened", "spent"]) // a static opening has no gate of its own
  const gated = D.at(add([], { ...turn, input: { text: "go" } }))
  assert.deepEqual(gated.node().events, ["opened", "spent"])
  assert.deepEqual(gated.post, ["spent"]) // a narrated opening's gate read its own events
})

test("TurnMemoCore memoizes windowOn, deliveredOn, residentOn, and ownResources across derived.at(path) calls", () => {
  const A = assemble(prepareCard({ ...full, lore: [] }, 0, undefined, { preparePure: sandbox.preparePure }), {})
  const core = makeTurnMemoCore()
  const budget = () => ({ ...windowBudget(), ceiling: 4000, stride: 1 })
  const D = derivedFor(core, A, budget)

  let boundaryReads = 0
  let readReads = 0
  let deliveriesReads = 0

  const base = add(add(add([], { input: { text: "first" } }), { input: { text: "second" } }), {
    input: { text: "third" },
  })
  const probeDeliveries = [
    {
      resourceId: ResourceId.make("card:probe"),
      revision: "1",
      title: "Probe",
      text: "body",
      source: "card" as const,
      residency: "window" as const,
    },
  ]
  const probeRead = [{ id: "probe", layer: 1 }]
  const instrumentedFirst: Turn = {
    ...base[0],
    get boundary() {
      boundaryReads++
      return undefined
    },
    get read() {
      readReads++
      return probeRead
    },
    get deliveries() {
      deliveriesReads++
      return probeDeliveries
    },
  }
  const path: Turn[] = [instrumentedFirst, base[1], base[2]]

  // Repeated window() calls across distinct derived.at(path) instances run windowOn (and transcriptEpoch) once
  const w1 = D.at(path).window()
  const w2 = D.at(path).window()
  const w3 = D.at(path).window()
  assert.equal(w1, w2)
  assert.equal(w2, w3)
  assert.equal(boundaryReads, 1)

  // Repeated resources() and gate() calls reuse cached deliveredOn(path) and ownResources()
  const r1 = D.at(path).resources()
  const r2 = D.at(path).resources()
  assert.equal(r1, r2)
  D.at(path).gate({ state: D.at(path).state, events: [], before: [] })
  D.at(path).gate({ state: D.at(path).state, events: [], before: [{ id: "extra", layer: 1 }] })
  D.at(path).resources(undefined, [{ id: "extra", layer: 1 }])
  assert.equal(readReads, 1)

  // Repeated resident() calls reuse residentOn(path, start) across derived.at(path) and memoize within an instance
  D.at(path).resident()
  D.at(path).resident()
  const here = D.at(path)
  assert.equal(here.resident(), here.resident())
  assert.equal(deliveriesReads, 1)

  // After-boundary resident("chapter") uses start = path.length and caches separately
  assert.equal(here.resident("chapter"), here.resident("chapter"))
  D.at(path).resident("chapter")
  assert.equal(deliveriesReads, 2)
})

test("Log.amend on an interior turn invalidates cached window, resources, and resident outputs", () => {
  const card: Card = {
    ...full,
    lore: full.lore.map((e) => ({ ...e, position: undefined, residency: "window" as const })),
  }
  const A = assemble(prepareCard(card, 0, undefined, { preparePure: sandbox.preparePure }), {})
  const core = makeTurnMemoCore()
  const D = derivedFor(core, A, () => ({ ...windowBudget(), ceiling: 4000, stride: 1 }))

  const mkTurn = (parent: NodeId | null, text: string): Omit<Turn, "id"> => ({
    parent,
    input: { text },
    read: [],
    deliveries: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: `Prose for ${text}` }],
    theaters: {},
  })

  let log = Log.of<Turn>()
  let c: Log.Change<Turn>
  ;[log, c] = Log.add(log, mkTurn(null, "turn-0"))
  const id0 = c.node!.id
  ;[log, c] = Log.add(log, mkTurn(id0, "turn-1"))
  const id1 = c.node!.id
  ;[log, c] = Log.add(log, mkTurn(id1, "turn-2"))
  const id2 = c.node!.id

  const originalPath = Log.chain(log, id2)
  const origWindow = D.at(originalPath).window()
  const origLi = D.at(originalPath)
    .resources()
    .find((r) => r.resourceId === "card:li")
  const origResident = D.at(originalPath).resident()
  assert.equal(origResident.length, 0)
  assert.ok(origLi)
  assert.equal(origLi.disclosures.length, 1)

  // Amend interior turn id1 in place: tail turn id2 keeps the exact same Turn object reference
  const amendedDelivery = {
    resourceId: ResourceId.make("card:li"),
    revision: "rev-amended",
    title: "Li",
    text: "Amended delivery",
    source: "card" as const,
    residency: "window" as const,
  }
  const [amendedLog] = Log.amend(log, id1, {
    read: [{ id: "li", layer: 2 }],
    deliveries: [amendedDelivery],
    reply: [{ type: "text", text: "A much longer amended narration reply for turn-1 that changes token count." }],
  })
  const updatedPath = Log.chain(amendedLog, id2)
  assert.equal(originalPath.at(-1), updatedPath.at(-1))

  const updatedWindow = D.at(updatedPath).window()
  assert.notEqual(updatedWindow.view.cut.tokens, origWindow.view.cut.tokens)

  const updatedLi = D.at(updatedPath)
    .resources()
    .find((r) => r.resourceId === "card:li")
  assert.ok(updatedLi)
  assert.equal(updatedLi.disclosures.length, 2)

  const updatedResident = D.at(updatedPath).resident()
  assert.deepEqual(
    updatedResident.map((d) => [d.resourceId, d.revision]),
    [["card:li", "rev-amended"]],
  )

  // Re-reading the original path still returns accurate original values
  assert.equal(D.at(originalPath).window().view.cut.tokens, origWindow.view.cut.tokens)
  assert.equal(D.at(originalPath).resident().length, 0)
})

test("Changing WindowBudget ceiling or from on the same path recomputes window() and resident() without stale hits", () => {
  const card: Card = {
    ...full,
    lore: [
      {
        id: "early",
        title: "Early",
        layers: ["Early lore"],
        unlock: { all: [] },
        residency: "window",
      },
      {
        id: "late",
        title: "Late",
        layers: ["Late lore"],
        unlock: { all: [] },
        residency: "window",
      },
    ],
  }
  const A = assemble(prepareCard(card, 0, undefined, { preparePure: sandbox.preparePure }), {})
  const core = makeTurnMemoCore()
  let currentBudget: WindowBudget = { ceiling: null, from: "default", stride: 1 }
  const D = derivedFor(core, A, () => currentBudget)

  const mkDelivery = (id: string) => ({
    resourceId: ResourceId.make(`card:${id}`),
    revision: "1",
    title: id,
    text: id,
    source: "card" as const,
    residency: "window" as const,
  })
  let path: Turn[] = []
  path = add(path, {
    input: { text: "turn zero input text" },
    reply: [{ type: "text", text: "turn zero narration prose" }],
    deliveries: [mkDelivery("early")],
  })
  path = add(path, {
    input: { text: "turn one input text" },
    reply: [{ type: "text", text: "turn one narration prose" }],
  })
  path = add(path, {
    input: { text: "turn two input text" },
    reply: [{ type: "text", text: "turn two narration prose" }],
    deliveries: [mkDelivery("late")],
  })

  // Unbounded ceiling keeps all turns -> both early and late are resident
  assert.equal(D.at(path).window().view.cut.outside, 0)
  assert.deepEqual(
    D.at(path)
      .resident()
      .map((d) => d.resourceId),
    ["card:early", "card:late"],
  )

  // Tight ceiling keeps only the last turn -> early delivery falls out of window residency
  const entries = projectModelTranscript(path)
  currentBudget = { ceiling: entries[2].tokens, from: "install", stride: 1 }
  const tightWindow = D.at(path).window()
  assert.equal(tightWindow.view.budget.ceiling, entries[2].tokens)
  assert.equal(tightWindow.view.budget.from, "install")
  assert.equal(tightWindow.view.cut.outside, 2)
  assert.deepEqual(
    D.at(path)
      .resident()
      .map((d) => d.resourceId),
    ["card:late"],
  )

  // Changing only `from` also produces a fresh WindowView with the new budget metadata
  currentBudget = { ceiling: entries[2].tokens, from: "conversation", stride: 1 }
  assert.equal(D.at(path).window().view.budget.from, "conversation")
})

test("MechanicsCache ownResources does not leak across assembly lore updates with the same mechanicsKey", () => {
  const core = makeTurnMemoCore()
  const budget = () => ({ ...windowBudget(), ceiling: 4000, stride: 1 })
  const A1 = assemble(prepareCard(full, 0, undefined, { preparePure: sandbox.preparePure }), {})
  const editedCard: Card = {
    ...full,
    lore: full.lore.map((e) => (e.id === "li" ? { ...e, layers: ["UPDATED_LI_LAYER_1"] } : e)),
  }
  const A2 = assemble(prepareCard(editedCard, 0, undefined, { preparePure: sandbox.preparePure }), {})
  assert.equal(A1.mechanicsKey, A2.mechanicsKey)

  const path = add([], { input: { text: "hello" } })
  const r1 = derivedFor(core, A1, budget)
    .at(path)
    .resources()
    .find((r) => r.resourceId === "card:li")
  const r2 = derivedFor(core, A2, budget)
    .at(path)
    .resources()
    .find((r) => r.resourceId === "card:li")
  assert.ok(r1 && r2)
  assert.notEqual(r1.text, r2.text)
  assert.ok(r2.text.includes("UPDATED_LI_LAYER_1"))
})
