import { test } from "vite-plus/test"
import { NodeId, ResourceId } from "../src/ids.ts"
// Tests for src/derived.ts: the facts code folds along a path, over hand-written Turns on the self-check card. No model,
// no session: the gate's counters and floors, the readable list, and the fold boundary asserted directly.
import assert from "node:assert/strict"
import { assemble, prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { holds } from "../src/cond.ts"
import { windowBudget, type WindowBudget } from "../src/budget.ts"
import { makeDerived } from "../src/derived.ts"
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
  return makeDerived(
    () => A,
    () => ({ budget: budget() }),
  )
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
  const d = derivedOf({ ...full, lore: [] }, () => ({ ...windowBudget(), player: ceiling, stride: 1 }))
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
  assert.equal(view().window().reading.window.cut.outside, 3)
  assert.deepEqual(
    history().map((m) => m.role),
    ["user", "assistant"],
  )
  ceiling = from(1)
  assert.equal(view().window().reading.window.cut.outside, 1)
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
