import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { test } from "vite-plus/test"
import { threeWayMerge, type MergeOutcome } from "../src/catalog/merge.ts"
import { diffValues } from "../src/catalog/receipt.ts"
import { normalizedAsset, revisionHash } from "../src/storage.ts"

function value(m: MergeOutcome) {
  assert.ok(m.ok, JSON.stringify(m))
  return m.value
}
const result = (m: MergeOutcome) =>
  m.ok ? m.value : m.conflicts.map((c) => [c.path, c.kind]).sort(([a], [b]) => a.localeCompare(b))
const pair = { base: Schema.Json, x: Schema.Json }
it.prop("either identity returns the changed side", pair, ({ base, x }) => {
  assert.deepEqual(value(threeWayMerge(base, base, x)), x)
  assert.deepEqual(value(threeWayMerge(base, x, base)), x)
})
it.prop("equal edits converge", pair, ({ base, x }) => assert.deepEqual(value(threeWayMerge(base, x, x)), x))
it.prop("swapping sides preserves values or conflict paths", { ...pair, y: Schema.Json }, ({ base, x, y }) => {
  assert.deepEqual(result(threeWayMerge(base, x, y)), result(threeWayMerge(base, y, x)))
})
const permutations = Arbitrary.array(Arbitrary.schema(Schema.Int), { minLength: 2, maxLength: 20 })
it.prop(
  "editing content commutes with a permutation",
  { ranks: permutations, text: Schema.String },
  ({ ranks, text }) => {
    const base = ranks.map((_, i) => ({ id: String(i), text: "" }))
    const order = base.toSorted((a, b) => ranks[Number(a.id)] - ranks[Number(b.id)])
    const change = (item: (typeof base)[number]) => ({ ...item, text: text + item.id })
    for (const [x, y] of [
      [order, base.map(change)],
      [base.map(change), order],
    ])
      assert.deepEqual(value(threeWayMerge(base, x, y)), order.map(change))
  },
)
const ids = (s: string) => s.split("").map((id) => ({ id }))
it.prop("keyed collections agree on all conflicts", { x: permutations, y: permutations }, ({ x, y }) => {
  const side = (a: number[]) => [...new Set(a.map((n) => Math.abs(n % 8)))].map((n, i) => ({ id: String(n), n: a[i] }))
  const base = ids("012345")
  assert.deepEqual(result(threeWayMerge(base, side(x), side(y))), result(threeWayMerge(base, side(y), side(x))))
})
test("ordering constraints combine disjoint moves, tie-break simultaneous inserts and reject cycles", () => {
  const m = (a: string, b: string, c: string) => threeWayMerge(ids(a), ids(b), ids(c))
  assert.deepEqual(value(m("abcd", "bacd", "abdc")), ids("badc"))
  assert.deepEqual(value(m("ab", "azb", "acb")), ids("aczb"))
  assert.deepEqual(result(m("abc", "bac", "acb")), [["", "order"]])
  assert.deepEqual(result(m("ab", "axyb", "ayxb")), [["", "order"]])
})
test("stable ids escape pointers, free text and unkeyed arrays are atomic", () => {
  const a = { id: "~/", text: "a" },
    b = { ...a, text: "b" },
    c = { ...a, text: "c" }
  assert.deepEqual(diffValues([a, ...ids("xyz")], ids("xyz")), [{ path: "/~0~1", before: a }])
  assert.deepEqual(result(threeWayMerge([a], [], [b])), [["/~0~1", "delete-modify"]])
  assert.deepEqual(result(threeWayMerge([], [a], [b])), [["/~0~1", "duplicate-add"]])
  assert.deepEqual(result(threeWayMerge([a], [c], [b])), [["/~0~1/text", "value"]])
  const card = (n: number) => ({ logic: String(n), greetings: [{ text: String(n) }] })
  assert.deepEqual(result(threeWayMerge(card(0), card(1), card(2))), [
    ["/greetings", "value"],
    ["/logic", "value"],
  ])
})
test("the default switches have one explicit, canonical revision", () => {
  const hash = (value: unknown) => revisionHash(normalizedAsset("card", value))
  assert.equal(hash({ id: "x", lore: ids("a") }), hash({ lore: [{ enabled: true, id: "a" }], id: "x" }))
  assert.notEqual(hash({ id: "x", lore: ids("a") }), hash({ lore: [{ enabled: false, id: "a" }], id: "x" }))
})
