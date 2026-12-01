import { test } from "vite-plus/test"
import { EntityId, NodeId, ProductId, ResourceId } from "../src/ids.ts"
// Tests for src/derived.ts: the facts code folds along a path, over hand-written Turns on the self-check card. No model,
// no session: the gate's counters and floors, the readable list, and the fold boundary asserted directly.
import assert from "node:assert/strict"
import { activeLore, makeCard, type Beat, type Card } from "../src/card.ts"
import type { State as Paths } from "../src/cond.ts"
import { gateOf, makeDerived } from "../src/derived.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import { makeLore } from "../src/lore.ts"
import { resolve } from "../src/layer.ts"
import { full } from "./cards/index.ts"

type Turn = TurnOf<Beat>
// Scripted prose is a few tokens a turn, so a budget of 0 folds as early as `keep` and `block` allow: two turns kept,
// the boundary a block of two behind them.
const derivedOf = (card: Card, policy = { budget: 0, keep: 2, block: 2 }) =>
  makeDerived({
    rpg: makeCard(card.rules),
    L: () => makeLore<Paths, readonly string[]>(activeLore(card).map((e) => ({ ...e, ...gateOf(e.id, e.offer) }))),
    lore: card.lore,
    products: () => resolve(card, {}).products,
    policy: () => policy,
  })
let next = 0
/** A turn appended to `path`, returning the longer path. */
const add = (path: readonly Turn[], t: Partial<Turn> = {}): Turn[] => [
  ...path,
  {
    changes: [],
    settlementStatus: "committed",
    settlementVersion: 0,
    deliveries: [],
    opportunities: [],
    id: NodeId.make(next++),
    parent: path.at(-1)?.id ?? null,
    input: { text: "wait" },
    read: [],
    beats: [],
    answers: {},
    end: "end",
    brief: { must: [], may: [] },
    reply: [{ type: "text", text: `PROSE#${next}` }],
    fired: [],
    violated: [],
    products: {},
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
    [g0.offered, g0.disclosures, g0.open],
    [[{ id: "echo", layer: 2 }], [{ id: "echo", layer: 1 }], [{ id: "echo", layer: 2 }]],
  )
  const a = add([], { read: g0.disclosures, fired: [{ id: "echo", layer: 2 }] })
  assert.deepEqual([counters(a), gate(a).offered], [{ since: 1, shown: 1, floor: 1 }, []]) // since = 1
  const b = add(a)
  assert.deepEqual([counters(b), gate(b).offered], [{ since: 2, shown: 1, floor: 1 }, [{ id: "echo", layer: 3 }]])
  // shown twice: the window never opens again
  const c = add(add(add(b, { fired: [{ id: "echo", layer: 3 }] })))
  assert.deepEqual([counters(c), gate(c).offered], [{ since: 3, shown: 2, floor: 1 }, []])
})

test("Unlock is shared by model resources and player catalog, while permissions are independent", () => {
  const D = derivedOf({ ...full, lore: full.lore.map((e) => ({ ...e, access: { model: true, player: true } })) })
  const a = add(add([], { answers: { warmth: "warm" } }), { answers: { warmth: "warm" } })
  const b = add(a, { answers: { warmth: "cold" } })
  assert.equal(D.at(b).state.bond, 3)
  assert.equal(D.at(b).gated().lore.li.floor, 2)
  assert.ok(
    D.at(b)
      .resources()
      .find((r) => r.resourceId === "card:li")!
      .text.includes(full.lore.find((e) => e.id === "li")!.layers![1]),
  )
})

// A tail patch cannot stand in for the entity's complete snapshot. Identity survives rename.
test("A tail patch cannot stand in for the entity's complete snapshot", () => {
  const D = derivedOf(full)
  const a = add([], {
    changes: [
      {
        kind: "insert_entity",
        collection: "people",
        entityId: EntityId.make("e_li"),
        data: { name: "Li", note: "Origin" },
      },
    ],
  })
  const old = D.at(a)
    .resources()
    .find((r) => r.resourceId === "memory:people/e_li")!
  assert.ok(
    D.at(a)
      .lookup()
      .readable()
      .some((r) => r.resourceId === old.resourceId),
  )
  const b = add(a, { deliveries: [old] })
  assert.ok(
    !D.at(b)
      .lookup()
      .readable()
      .some((r) => r.resourceId === old.resourceId),
  )
  const c = add(b, {
    changes: [
      {
        kind: "patch_entity",
        collection: "people",
        entityId: EntityId.make("e_li"),
        patch: { name: "Renamed" },
        prev: { name: "Li", note: "Origin" },
      },
    ],
  })
  const next = D.at(c)
    .lookup()
    .readable()
    .find((r) => r.resourceId === old.resourceId)!
  assert.notEqual(next.revision, old.revision)
  assert.match(next.text, /Origin/)
  assert.match(next.text, /Renamed/)
  const d = add(c, { deliveries: [next] })
  assert.ok(
    !D.at(d)
      .lookup()
      .readable()
      .some((r) => r.resourceId === old.resourceId),
  )
  const unloaded = add(add(add(d)))
  assert.ok(
    D.at(unloaded)
      .lookup()
      .readable()
      .some((r) => r.resourceId === old.resourceId),
  )
  assert.equal(
    D.at(b)
      .resources()
      .find((r) => r.resourceId === old.resourceId)!.revision,
    old.revision,
  )
  const deleted = add(d, {
    changes: [
      {
        kind: "remove_entity",
        collection: "people",
        entityId: EntityId.make("e_li"),
        prev: { name: "Renamed", note: "Origin" },
      },
    ],
  })
  assert.ok(
    !D.at(deleted)
      .resources()
      .some((r) => r.resourceId === old.resourceId),
  )
  const recreated = add(deleted, {
    changes: [
      {
        kind: "insert_entity",
        collection: "people",
        entityId: EntityId.make("e_other"),
        data: { name: "Li", note: "Other" },
      },
    ],
  })
  assert.ok(
    D.at(recreated)
      .resources()
      .some((r) => r.resourceId === "memory:people/e_other"),
  )
})

test("Full Current injection makes that revision resident without claiming prose contains it", () => {
  const card = { ...full, products: full.products!.map((p) => (p.id === "people" ? { ...p, feed: true } : p)) }
  const D = derivedOf(card)
  const a = add([], {
    changes: [
      {
        kind: "insert_entity",
        collection: "people",
        entityId: EntityId.make("e_li"),
        data: { name: "Li", note: "Origin" },
      },
    ],
  })
  assert.ok(D.at(a).known().current!.includes("Origin"))
  assert.ok(
    !D.at(a)
      .lookup()
      .readable()
      .some((r) => r.resourceId.startsWith("memory:")),
  )
})

test("World participates in settlement dependencies, including an amended ancestor with unchanged scalar state", () => {
  const card: Card = {
    ...full,
    lore: [],
    rules: { fields: [], actions: [{ id: "pass", text: "Pass", when: { path: "world.scene.open", is: true } }] },
    products: [
      {
        id: ProductId.make("scene"),
        role: "world",
        text: "Scene",
        shape: { kind: "record", keys: [{ key: "open", type: "boolean" }] },
        initial: { open: true },
      },
    ],
  }
  const rpg = makeCard(card.rules)
  let folds = 0
  const D = makeDerived({
    rpg: {
      ...rpg,
      fold: (...args) => {
        folds++
        return rpg.fold(...args)
      },
    },
    L: () => makeLore([]),
    lore: [],
    products: () => resolve(card, {}).products,
    policy: () => ({ budget: 0, keep: 2, block: 2 }),
  })
  const parent = add([], { changes: [{ kind: "patch_record", product: "scene", patch: { open: true }, prev: {} }] })
  const path = add(parent, { beats: [{ next: "pass", seed: 0 }] })
  assert.deepEqual(D.at(path).state, {})
  const firstFolds = folds
  D.at(path).node()
  D.at(path).context()
  assert.equal(folds, firstFolds, "reads of the same world path must reuse settlements")
  const amended = {
    ...parent[0],
    changes: [{ kind: "patch_record" as const, product: "scene", patch: { open: false }, prev: {} }],
  }
  assert.deepEqual(D.at([amended, path[1]]).context().world, { scene: { open: false } })
  assert.deepEqual(D.at(path).context().world, { scene: { open: true } }) // original branch still correct
  const adjusted = {
    ...path[1],
    changes: [{ kind: "patch_record" as const, product: "scene", patch: { open: false }, prev: {} }],
  }
  assert.deepEqual(D.at([parent[0], adjusted]).context().world, { scene: { open: false } })
  assert.deepEqual(D.at(path).context().world, { scene: { open: true } })
})

test("Re-read the same immutable branch after changing the active chronicle selection", () => {
  const defs = ["timeline", "diary"].map((id) => ({
    id: ProductId.make(id),
    role: "chronicle" as const,
    text: id,
    shape: { kind: "text" as const },
    on: true,
    feed: true,
  }))
  let active = defs
  const d = makeDerived({
    rpg: makeCard(full.rules),
    L: () => makeLore([]),
    lore: [],
    products: () => active,
    policy: () => ({ budget: 0, keep: 2, block: 2 }),
  })
  let path: Turn[] = []
  for (let i = 0; i < 4; i++) {
    path = add(path, {
      input: { text: i === 2 ? "" : String(i) },
      products: { diary: "D" + i, timeline: "T" + i },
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
  assert.equal(view().summary()?.text, "Summary: T0 D0 T1 D1")
  assert.deepEqual(view().known(), { known: "Known: T0; D0; T1; D1; T2; D2; T3; D3", current: undefined })
  active = defs.slice(1)
  assert.equal(view().summary()?.text, "Summary: D0 D1")
  active = []
  assert.equal(view().summary(), undefined)
  assert.equal(view().known().known, "")
  assert.deepEqual(
    view()
      .history()
      .map((m) => m.role),
    ["user", "assistant"],
  )
  assert.equal(view().history()[0]?.text, "3")
  assert.deepEqual(
    view()
      .resident()
      .map((d) => d.resourceId),
    [],
  )
  assert.equal(view().ledger()[0]?.text, " → -; read -; fired -\n3 → -; read -; fired -")
})

test("derived values follow a card's own rules", () => {
  const card: Card = {
    ...full,
    lore: [],
    products: [
      {
        id: ProductId.make("bag"),
        role: "world",
        text: "Items",
        shape: {
          kind: "table",
          filter: { path: "mass", op: "gt", value: 100 },
          columns: [{ key: "mass", type: "int" }],
        },
        initial: { key: { mass: 2 }, stone: { mass: 5 } },
      },
    ],
    rules: {
      actions: [],
      fields: [],
      derived: [
        { id: "total", op: "sum", table: "bag", column: "mass" },
        { id: "heavy", op: "count", table: "bag", where: { path: "mass", op: "gte", value: 4 } },
        { id: "hasKey", op: "any", table: "bag", where: { path: "entityId", is: "key" } },
      ],
    },
  }
  const d = derivedOf(card)
  assert.deepEqual(d.at([]).context().derived, { total: 7, heavy: 1, hasKey: true })
  const empty = add([], {
    changes: ["key", "stone"].map((id) => ({
      kind: "remove_entity" as const,
      collection: "bag",
      entityId: EntityId.make(id),
      prev: {},
    })),
  })
  assert.deepEqual(d.at(empty).context().derived, { total: 0, heavy: 0, hasKey: false })
})

// A digest can introduce the very entity consumed by the passage opening.
// The model's patch and the player's adjustment settle after that pre snapshot.
test("A digest can introduce the very entity consumed by the passage opening", () => {
  const D = derivedOf({
    ...full,
    lore: [],
    rules: { fields: [], actions: [] },
    products: [
      {
        id: ProductId.make("bag"),
        role: "world",
        text: "inventory",
        shape: { kind: "table", columns: [{ key: "charges", type: "int" }] },
      },
    ],
  })
  const product = { collection: "bag", entityId: EntityId.make("key") }
  const node = D.at(
    add([], {
      passageSeed: { products: {}, changes: [{ kind: "insert_entity", ...product, data: { charges: 3 } }] },
      opening: [{ world: "bag", entityId: EntityId.make("key"), patch: { charges: 2 } }],
      changes: [{ kind: "patch_entity", ...product, prev: { charges: 2 }, patch: { charges: 1 } }],
      adjust: [{ world: "bag", entityId: EntityId.make("key"), remove: true }],
    }),
  )
  assert.deepEqual(node.pre.world.bag, { key: { charges: 2 } })
  assert.deepEqual(node.context().world.bag, {})
  assert.deepEqual(
    node.node().worldChanges.map((c) => c.kind),
    ["insert_entity", "patch_entity", "patch_entity", "remove_entity"],
  )
})
