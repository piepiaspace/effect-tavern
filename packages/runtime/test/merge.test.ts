import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { test, vi } from "vite-plus/test"
import * as canonicalJsonMod from "../src/canonical-json.ts"
import { canonicalJson } from "../src/canonical-json.ts"
import { diffTarget, mergeTarget, same, threeWayMerge, type MergeOutcome } from "../src/catalog/merge.ts"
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

test("a role's works merge one by one: the first of them written and the next are two edits", () => {
  const [main, spare] = ["main", "spare"].map((model) => ({ provider: "vendor", model }))
  const narrate = { works: { narrate: { model: main } } }
  const polish = { works: { polish: { model: spare } } }
  // the write that opened `works` undone after another work was set
  const undone = mergeTarget("agent", narrate, { works: { ...narrate.works, ...polish.works } }, {})
  assert.deepEqual(undone, { ok: true, value: polish })
  // the first work's one setting undone after a second was set beside it
  const beside = mergeTarget("agent", narrate, { works: { narrate: { model: main, effort: "low" } } }, {})
  assert.deepEqual(beside, { ok: true, value: { works: { narrate: { effort: "low" } } } })
  assert.deepEqual(mergeTarget("agent", narrate, narrate, {}), { ok: true, value: {} }, "nothing empty is left")
  assert.deepEqual(mergeTarget("agent", {}, narrate, polish), {
    ok: true,
    value: { works: { ...narrate.works, ...polish.works } },
  })
  assert.deepEqual(diffTarget("agent", {}, narrate), [{ path: "/works/narrate/model", after: main }])
})
test("a model is merged whole: one side's provider never meets the other's model", () => {
  const on = (provider: string, model: string) => ({ works: { narrate: { model: { provider, model } } } })
  const at = "/works/narrate/model"
  const m = mergeTarget("agent", on("a", "one"), on("b", "one"), on("a", "two"))
  assert.deepEqual(result(m), [[at, "value"]])
  assert.deepEqual(diffTarget("agent", on("a", "one"), on("b", "one")), [
    { path: at, before: { provider: "a", model: "one" }, after: { provider: "b", model: "one" } },
  ])
  assert.deepEqual(result(mergeTarget("agent", {}, on("a", "one"), on("b", "one"))), [[at, "value"]])
})

test("same matches canonicalJson across key order, undefined properties, undefined array elements, non-finite numbers, and nested structures", () => {
  const sparse: unknown[] = []
  sparse[1] = 2
  const cases: readonly [unknown, unknown, boolean][] = [
    [{ a: 1, b: 2 }, { b: 2, a: 1 }, true],
    [{ a: { x: 1, y: 2 }, b: [1, 2] }, { b: [1, 2], a: { y: 2, x: 1 } }, true],
    [{ a: 1, b: undefined }, { a: 1 }, true],
    [{ a: 1, b: undefined }, { a: 1, c: undefined }, true],
    [{ a: undefined }, {}, true],
    [{ a: undefined }, { a: null }, false],
    [{ a: null }, { a: undefined }, false],
    [[1, undefined, 3], [1, null, 3], true],
    [sparse, [null, 2], true],
    [[undefined], [], false],
    [Number.NaN, null, true],
    [Number.NaN, Number.NaN, true],
    [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true],
    [{ n: Number.NaN, inf: Number.POSITIVE_INFINITY }, { inf: null, n: null }, true],
    [[[1, undefined], { b: 2, a: 1 }], [[1, null], { a: 1, b: 2, c: undefined }], true],
    [[[1, 2], { a: 1 }], [[1, 3], { a: 1 }], false],
    [{ toString: 1 }, {}, false],
    [[], {}, false],
    [-0, 0, true],
  ]
  for (const [a, b, expected] of cases) {
    assert.equal(same(a as Schema.Json, b as Schema.Json), expected)
    assert.equal(canonicalJson(a) === canonicalJson(b), expected)
  }
  assert.equal(same(undefined, undefined), true)
  assert.equal(same(undefined, null), false)
  assert.equal(same(null, undefined), false)
})

it.prop(
  "same agrees with canonicalJson equality on arbitrary JSON values",
  { a: Schema.Json, b: Schema.Json },
  ({ a, b }) => {
    assert.equal(same(a, b), canonicalJson(a) === canonicalJson(b))
  },
)

test("diffValues and threeWayMerge perform zero canonicalJson calls and preserve keyed-array conflict semantics", () => {
  const base: Schema.Json = {
    title: "Archive",
    lore: [
      { id: "p", text: "One", tags: ["a", "b"] },
      { id: "q", text: "Two", tags: ["c"] },
    ],
    meta: { x: 1, y: 2 },
  }
  const ours: Schema.Json = {
    meta: { y: 2, x: 1 },
    title: "Archive",
    lore: [
      { tags: ["a", "b"], text: "One (ours)", id: "p" },
      { id: "q", text: "Two", tags: ["c"] },
    ],
  }
  const theirs: Schema.Json = {
    title: "Archive",
    lore: [
      { id: "p", text: "One", tags: ["a", "b"] },
      { id: "q", text: "Two (theirs)", tags: ["c"] },
    ],
    meta: { x: 1, y: 2 },
  }
  const conflicting: Schema.Json = {
    title: "Archive",
    lore: [
      { id: "p", text: "One (theirs)", tags: ["a", "b"] },
      { id: "q", text: "Two", tags: ["c"] },
    ],
    meta: { x: 1, y: 2 },
  }
  const spy = vi.spyOn(canonicalJsonMod, "canonicalJson")
  try {
    const diff = diffValues(base, ours)
    const merged = threeWayMerge(base, ours, theirs)
    const conflict = threeWayMerge(base, ours, conflicting)
    assert.equal(spy.mock.calls.length, 0)
    assert.deepEqual(diff, [{ path: "/lore/p/text", before: "One", after: "One (ours)" }])
    assert.ok(merged.ok)
    assert.deepEqual(merged.value, {
      title: "Archive",
      lore: [
        { id: "p", text: "One (ours)", tags: ["a", "b"] },
        { id: "q", text: "Two (theirs)", tags: ["c"] },
      ],
      meta: { y: 2, x: 1 },
    })
    assert.deepEqual(result(conflict), [["/lore/p/text", "value"]])
  } finally {
    spy.mockRestore()
  }
})
