import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { canonicalJson } from "../src/canonical-json.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import { windowBudget } from "../src/budget.ts"
import { derivedFor, makeTurnMemoCore } from "../src/derived.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import { full } from "./cards/index.ts"

test("canonicalJson() matches JSON.stringify/parse sorted output for edge cases", () => {
  // oxlint-disable-next-line no-sparse-arrays -- sparse array fixture to verify canonicalJson() parity with JSON.stringify.
  const sparse: unknown[] = [1, , 3]
  const withToJson = { b: new Date(0), a: { toJSON: () => ({ y: 2, x: 1, z: undefined }) } }
  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    42.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'hello\n"world"中文',
    { z: 1, a: undefined, m: () => {}, b: [undefined, () => {}, 2, null] },
    sparse,
    withToJson,
    { boxed: [new Number(7), new String("hi"), new Boolean(false)] },
  ]
  for (const value of cases) {
    const parsed = JSON.parse(JSON.stringify(value))
    const expected = JSON.stringify(parsed, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    )
    assert.equal(canonicalJson(value), expected)
  }
  assert.throws(() => canonicalJson(undefined), TypeError)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => canonicalJson(cyclic), TypeError)
})

test("derived incremental gated() stays accurate across multi-turn paths, amendments, and lore edits", () => {
  type Turn = TurnOf
  let nextId = 0
  const mkTurn = (parent: NodeId | null, patch: Partial<Turn> = {}): Turn => ({
    id: NodeId.make(nextId++),
    parent,
    input: { text: "go" },
    read: [],
    deliveries: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "ok" }],
    theaters: {},
    ...patch,
  })

  const core = makeTurnMemoCore()
  const policy = () => ({ ...windowBudget(), ceiling: 1000, stride: 1 })
  const A1 = assemble(prepareCard(full, 0), {})
  const D1 = derivedFor(core, A1, policy)

  const bond = (value: number) => [{ op: "replace" as const, path: "/bond", value }]
  const t0 = mkTurn(null, {
    record: { patches: bond(4), events: [] },
    read: [
      { id: "secret", layer: 1 },
      { id: "secret", layer: 2 },
    ],
  })
  const t1 = mkTurn(t0.id, { record: { patches: bond(8), events: [] } })
  const t2 = mkTurn(t1.id, { record: { patches: bond(3), events: [] } })
  const path = [t0, t1, t2]

  const loreOf = (d: ReturnType<typeof D1.at>, extra?: readonly { id: string; layer: number }[]) =>
    d.gated(extra).lore as Record<string, unknown>

  // Warm cache on full path and prefix
  assert.deepEqual(loreOf(D1.at([t0])).secret, { since: 1, shown: 1, floor: 1 })
  assert.deepEqual(loreOf(D1.at(path)).secret, { since: 3, shown: 1, floor: 2 })
  // Extra disclosure in current turn counts as since=0, shown+1
  assert.deepEqual(loreOf(D1.at(path), [{ id: "secret", layer: 2 }]).secret, { since: 0, shown: 2, floor: 2 })

  // Amending an ancestor turn invalidates descendant gate prefix
  const t1Cold = { ...t1, record: { patches: bond(3), events: [] } }
  assert.deepEqual(loreOf(D1.at([t0, t1Cold, t2])).secret, { since: 3, shown: 1, floor: 1 })

  // Editing lore on the card invalidates gate table even with the same mechanicsKey
  const editedCard = {
    ...full,
    lore: full.lore.map((e) =>
      e.id === "secret" ? { ...e, unlock: [{ all: [] }, { path: "bond", op: "gte" as const, value: 99 }] } : e,
    ),
  }
  const A2 = assemble(prepareCard(editedCard, 0), {})
  const D2 = derivedFor(core, A2, policy)
  assert.equal(A2.mechanicsKey, A1.mechanicsKey)
  assert.deepEqual(loreOf(D2.at(path)).secret, { since: 3, shown: 1, floor: 1 })
})

test("derived gated() and lore.counters() preserve own-property lookup for __proto__ lore ID", () => {
  const card = {
    ...full,
    lore: [
      {
        id: "__proto__",
        title: "Proto",
        layers: ["layer 1"],
        unlock: [{ all: [] }],
      },
    ],
  }
  const A = assemble(prepareCard(card, 0), {})
  const D = derivedFor(makeTurnMemoCore(), A, () => ({ ...windowBudget(), ceiling: 1000, stride: 1 }))
  const gated = D.at([]).gated()
  const lore = gated.lore as Record<string, unknown>
  assert.equal(Object.hasOwn(lore, "__proto__"), true)
  assert.deepEqual(lore["__proto__"], { since: Infinity, shown: 0, floor: 1 })
})
