import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { test } from "vite-plus/test"
import { canonicalJson } from "../src/canonical-json.ts"
import { threeWayMerge, type MergeOutcome } from "../src/catalog/merge.ts"
import { diffValues, putAll } from "../src/catalog/receipt.ts"
import { normalizedAsset, revisionHash } from "../src/storage.ts"

const result = (m: MergeOutcome) =>
  m.ok ? m.value : m.conflicts.map((c) => [c.path, c.kind]).sort(([a], [b]) => a.localeCompare(b))
const equal = (a: Schema.Json, b: Schema.Json) => assert.equal(canonicalJson(a), canonicalJson(b))
const merges = (base: Schema.Json, x: Schema.Json, y: Schema.Json, value: Schema.Json) => {
  const m = threeWayMerge(base, x, y)
  assert.ok(m.ok, JSON.stringify(m))
  equal(m.value, value)
}

// An asset small enough that three of them share entries, edit the same fields and disagree on the order.
const word = Arbitrary.schema(Schema.Literals(["", "a", "b"]))
const entry = Arbitrary.all({ id: Arbitrary.schema(Schema.Literals(["p", "q", "r", "s", "~/"])), text: word })
const asset = Arbitrary.all({
  title: word,
  lore: Arbitrary.array(entry, { maxLength: 6 }).pipe(
    Arbitrary.map((items) => items.filter((item, i) => items.findIndex((other) => other.id === item.id) === i)),
  ),
})

for (const [shape, side] of [
  ["any JSON", Arbitrary.schema(Schema.Json)],
  ["entries with ids", asset],
] as const) {
  const sides = { base: side, x: side, y: side }
  it.prop(`${shape}: one side's edits stand alone, and equal edits converge`, sides, ({ base, x }) => {
    merges(base, base, x, x)
    merges(base, x, base, x)
    merges(base, x, x, x)
  })
  it.prop(`${shape}: the sides swap without changing the value or the conflicts`, sides, ({ base, x, y }) =>
    assert.equal(canonicalJson(result(threeWayMerge(base, x, y))), canonicalJson(result(threeWayMerge(base, y, x)))),
  )
  it.prop(`${shape}: a merge holds every edit of both sides`, sides, ({ base, x, y }) => {
    const m = threeWayMerge(base, x, y)
    if (!m.ok) return
    merges(base, m.value, x, m.value)
    merges(base, m.value, y, m.value)
  })
}

const ids = (s: string) => s.split("").map((id) => ({ id }))
const five = <A>(item: Arbitrary.Arbitrary<A>) => Arbitrary.array(item, { minLength: 5, maxLength: 5 })
it.prop(
  "one side's content and the other's order both stand",
  { ranks: five(Arbitrary.schema(Schema.Int)), texts: five(word) },
  ({ ranks, texts }) => {
    const base = ids("pqrst").map((item) => ({ ...item, text: "" }))
    const at = (item: { id: string }) => "pqrst".indexOf(item.id)
    const order = base.toSorted((a, b) => ranks[at(a)] - ranks[at(b)])
    const edit = (item: { id: string }) => ({ ...item, text: texts[at(item)] })
    merges(base, order, base.map(edit), order.map(edit))
  },
)

const replayed = (a: Schema.Json, b: Schema.Json) =>
  equal(
    putAll(
      a,
      diffValues(a, b).map(({ path, after }) => ({ path, ...(after !== undefined && { to: after }) })),
    )!,
    b,
  )
it.prop("a diff of any JSON replays", { a: Schema.Json, b: Schema.Json }, ({ a, b }) => replayed(a, b))
it.prop(
  "a diff of edited and removed entries replays, whatever stood before them",
  { a: asset, title: word, kept: five(Arbitrary.schema(Schema.Boolean)), texts: five(word) },
  ({ a, title, kept, texts }) =>
    replayed(a, { title, lore: a.lore.filter((_, i) => kept[i]).map((item, i) => ({ ...item, text: texts[i] })) }),
)

test("disjoint moves combine, additions to one gap sort by id, and a cycle is a conflict of order", () => {
  const m = (a: string, b: string, c: string) => result(threeWayMerge(ids(a), ids(b), ids(c)))
  assert.deepEqual(m("abcd", "bacd", "abdc"), ids("badc"))
  assert.deepEqual(m("ab", "azb", "acb"), ids("aczb"))
  assert.deepEqual(m("abc", "bac", "acb"), [["", "order"]])
  assert.deepEqual(m("ab", "axyb", "ayxb"), [["", "order"]])
})
test("a diff shows the entry that came or went and a reorder once, never the entries after it", () => {
  const [p, q, r] = ids("pqr")
  assert.deepEqual(diffValues([p, q, r], [q, r]), [{ path: "/p", before: p }])
  assert.deepEqual(diffValues([q, r], [p, q, r]), [{ path: "/p", after: p }])
  assert.deepEqual(diffValues({ lore: [p, q, r] }, { lore: [r, p, q] }), [
    { path: "/lore", before: ["p", "q", "r"], after: ["r", "p", "q"] },
  ])
})
test("each conflict names its place and kind; an array without ids is one value", () => {
  const [a, b, c] = ["a", "b", "c"].map((text) => ({ id: "~/", text }))
  const m = (base: Schema.Json, x: Schema.Json, y: Schema.Json) => result(threeWayMerge(base, x, y))
  assert.deepEqual(m([a], [], [b]), [["/~0~1", "delete-modify"]])
  assert.deepEqual(m([], [a], [b]), [["/~0~1", "duplicate-add"]])
  assert.deepEqual(m([a], [c], [b]), [["/~0~1/text", "value"]])
  assert.deepEqual(m({ g: [{ text: "a" }] }, { g: [{ text: "b" }] }, { g: [{ text: "c" }] }), [["/g", "value"]])
})
test("a switch left out and the same switch on are one revision; off is another", () => {
  const hash = (value: unknown) => revisionHash(normalizedAsset("card", value))
  assert.equal(hash({ id: "x", lore: ids("a") }), hash({ lore: [{ enabled: true, id: "a" }], id: "x" }))
  assert.notEqual(hash({ id: "x", lore: ids("a") }), hash({ lore: [{ enabled: false, id: "a" }], id: "x" }))
})
