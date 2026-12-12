// Tests for src/card.ts: conditions, greeting patches, card decoding, display helpers, facets, and state lookup.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Schema } from "effect"
import { cuts, drawn, Greeting, decodeCard } from "../src/card.ts"
import { full, loadCard, plain } from "./cards/index.ts"
import { facets } from "../src/assembly.ts"
import { cardView } from "../src/session.ts"
import { holds, lookup } from "../src/cond.ts"
import { ProductId } from "../src/ids.ts"
import { applyPatch, compileState, fieldMeta } from "../src/state.ts"
import { labels } from "../src/phrase.ts"

test("Cond's leaves: state paths, derived/lore namespaces, and turn events", () => {
  assert.equal(holds({ path: "npc.trust", is: 3 }, { "npc.trust": 3, npc: { trust: 1 } }), true)
  assert.equal(holds({ path: "lore.li.since", op: "gte", value: 2 }, { lore: { li: { since: 2 } } }), true)
  assert.equal(holds({ path: "npc.missing", is: 0 }, {}), false)
  assert.equal(holds({ event: "strike:hit" }, {}, ["strike:hit"]), true)
  assert.equal(
    holds({ all: [{ event: "strike:hit" }, { path: "foe", op: "gt", value: 0 }] }, { foe: 20 }, ["strike:miss"]),
    false,
  )
})

test("Greeting patches, card metadata, duplicate fiction id, catalogs, and theaters", () => {
  const compiled = compileState({
    schema: {
      type: "object",
      properties: {
        route: { type: "string", enum: ["calm", "blood"] },
        heat: { type: "integer", minimum: 0, maximum: 10 },
      },
      required: ["route", "heat"],
    },
    initial: { route: "calm", heat: 2 },
  })
  const g = Schema.decodeUnknownSync(Greeting)({
    text: "G",
    patches: [{ op: "replace", path: "/route", value: "blood" }],
    events: ["riot"],
  })
  assert.deepEqual(applyPatch(compiled.initial, g.patches!), { route: "blood", heat: 2 })
  assert.deepEqual(g.events, ["riot"])
  assert.throws(() => Schema.decodeUnknownSync(Greeting)({ text: "G", patches: [{ op: "go", path: "/route" }] }))
  assert.deepEqual(decodeCard({ ...full, version: "1.2", source: "hand" }).version, "1.2") // optional metadata, decoded as-is
  assert.throws(
    () =>
      decodeCard({
        ...full,
        fiction: [
          { id: "a", text: "First" },
          { id: "a", text: "Second" },
        ],
      }),
    /fiction\[1\].*duplicate id/,
  )
  const catalogued = decodeCard({ ...full, catalogs: [cg], theaters: [pics] })
  assert.deepEqual(catalogued.catalogs, [cg])
  assert.deepEqual(catalogued.theaters, [pics])
  assert.deepEqual(cardView(catalogued).catalogs, [cg])
  assert.throws(() => decodeCard({ ...full, catalogs: [{ id: "cg" }] }))
  assert.equal(decodeCard({ ...full, director: {} }).director, true)
  assert.deepEqual(decodeCard({ ...full, director: { codeMode: false } }).director, { codeMode: false })
  assert.deepEqual(decodeCard({ ...full, director: { codeMode: true } }).director, { codeMode: true })
})

// catalogs: items by id with an optional `when` and variant files; a theater string property names one via `x-catalog`;
// the card view sends them as declared
const cg = {
  id: "cg",
  baseUrl: "https://img/",
  items: [
    { id: "a", variants: ["a1.png"] },
    { id: "b", when: { path: "hp", op: "lt", value: 5 } },
  ],
}

const pics = {
  id: ProductId.make("pics"),
  text: "pics",
  schema: {
    type: "array",
    items: { type: "object", properties: { id: { type: "string", "x-catalog": "cg" } }, required: ["id"] },
  },
}

test("a card is a YAML file by name: a missing one fails naming the file", async () => {
  await assert.rejects(loadCard("nowhere"), /nowhere\.yaml/)
})

test("What a client draws a field as", () => {
  for (const path of ["heat", "/heat", "state.heat", "/state/heat"])
    assert.deepEqual(cuts("/heat", 0, 10, [{ path, op: "gte", value: 3 }]), [3])
  // What a client draws a field as. Cuts: 0 (when min < 0 < max) and any threshold on the path strictly inside
  // (min, max), sorted and deduplicated; gt / lte on an int turn one above their value. Then the verdict: a scale below
  // zero or with two or more stages, else a gauge, unless `x-view` says; an enum steps, a one-sided int a value row.
  assert.deepEqual(cuts("hp", 0, 100), [])
  assert.deepEqual(
    cuts("hp", 0, 100, [
      { path: "hp", op: "gt", value: 50 },
      { path: "hp", op: "lte", value: 50 },
    ]),
    [51],
  )
  assert.deepEqual(
    cuts("好感度", -30, 100, [
      {
        all: [
          { path: "好感度", op: "gte", value: -100 },
          { path: "好感度", op: "lt", value: 20 },
        ],
      },
      {
        all: [
          { path: "好感度", op: "gte", value: 20 },
          { path: "好感度", op: "lt", value: 40 },
        ],
      },
      { path: "好感度", op: "gte", value: 90 },
      { not: { path: "好感度", op: "gte", value: 60 } },
      { path: "other", op: "gte", value: 50 },
      undefined,
    ]),
    [0, 20, 40, 60, 90],
  )
  assert.deepEqual(drawn(intNode({ minimum: 0, maximum: 100 })), { as: "gauge", cuts: [] })
  assert.deepEqual(drawn(intNode({ minimum: 0, maximum: 10 }), [{ path: "x", op: "gte", value: 6 }]), {
    as: "gauge",
    cuts: [6],
  })
  assert.deepEqual(
    drawn(intNode({ minimum: 0, maximum: 10 }), [
      { path: "x", op: "lt", value: 3 },
      { path: "x", op: "lt", value: 6 },
    ]),
    { as: "scale", cuts: [3, 6] },
  )
  assert.deepEqual(drawn(intNode({ minimum: -30, maximum: 100 })), { as: "scale", cuts: [0] })
  assert.deepEqual(
    drawn(intNode({ minimum: 0, maximum: 10, "x-view": "gauge" }), [
      { path: "x", op: "lt", value: 3 },
      { path: "x", op: "lt", value: 6 },
    ]),
    { as: "gauge", cuts: [3, 6] },
  )
  assert.deepEqual(drawn(intNode({ minimum: 0, maximum: 100, "x-view": "scale" })), { as: "scale", cuts: [] })
  assert.deepEqual(drawn(intNode({ minimum: 0 })), { as: "value" })
  const enumNode = compileState({
    schema: { type: "object", properties: { m: { type: "string", enum: ["a", "b"] } }, required: ["m"] },
    initial: { m: "a" },
  }).resolvePointer("/m")!
  assert.deepEqual(drawn(enumNode), { as: "steps" })
})

const intNode = (prop: Record<string, unknown>) =>
  compileState({
    schema: { type: "object", properties: { x: { type: "integer", ...prop } }, required: ["x"] },
    initial: { x: 0 },
  }).resolvePointer("/x")!

test("facets (assembly.ts): what a card is, off its structure", async () => {
  // facets: what a card is, off its structure. 竹林 has state, lore and more than one opening; 伴星 (no state, no
  // lore) has none, and a note-default card reads as author mode. `tokens` is the head estimate cardView reports too.
  const { tokens: head, ...wuxia } = facets(full)
  assert.deepEqual(wuxia, {
    hasPlayerCharacter: true,
    fields: true,
    logic: false,
    theaters: false,
    lore: true,
    openings: true,
  })
  assert.equal(head, cardView(full, plain).meta.tokens.head)
  const banxing = await loadCard("banxing")
  assert.deepEqual(
    { ...facets(banxing), tokens: 0 },
    {
      hasPlayerCharacter: true,
      fields: false,
      logic: false,
      theaters: false,
      lore: false,
      openings: false,
      tokens: 0,
    },
  )
  assert.equal(facets({ ...banxing, hasPlayerCharacter: false }).hasPlayerCharacter, false)
  assert.equal(
    facets({
      ...full,
      state: {
        schema: { type: "object", properties: { secret: { type: "integer", "x-hidden": true } }, required: ["secret"] },
        initial: { secret: 0 },
      },
    }).fields,
    false,
  ) // a hidden field is not state the player sees
})

// A declared band may have no match below its first threshold.
test("A declared band may have no match below its first threshold", () => {
  const compiled = compileState({
    schema: {
      type: "object",
      properties: {
        stats: {
          type: "object",
          properties: {
            heat: {
              type: "integer",
              "x-bands": [{ id: "warm", min: 0, label: "Warm" }],
            },
          },
          required: ["heat"],
        },
        age: { type: "integer" },
      },
      required: ["stats", "age"],
    },
    initial: { stats: { heat: -1 }, age: 8 },
  })
  const meta = fieldMeta(compiled, compiled.initial)
  const label = labels(compiled)
  for (const path of ["stats.heat", "/stats/heat", "state.stats.heat", "/state/stats/heat"])
    assert.equal(label(path), "stats.heat")
  const state = { state: compiled.initial, meta, derived: { "party.size": 0 } }
  assert.equal(lookup(state, "derived.party.size"), 0)
  assert.equal(meta["/stats/heat"]?.label, "stats.heat")
  assert.equal(meta["/stats/heat"]?.bandLabel, undefined)
  assert.equal(lookup(state, "meta.stats.heat.label"), "stats.heat")
  assert.equal(lookup(state, "/meta/~1stats~1heat/label"), "stats.heat")
  assert.equal(holds({ path: "/stats/heat", band: "warm" }, state), false)
  assert.equal(lookup(state, "derived.typo"), undefined)
  assert.equal(lookup(state, "derived.constructor"), undefined)
})
