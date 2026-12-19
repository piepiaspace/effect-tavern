// The fields of a state (state-walk.ts `fieldsOf`): on the schema alone a nullable object's and each union branch's
// fields are fields at their paths, a list's items and a map's values stand under `*`; fieldMeta keys a field under
// `*` by each place the state fills; on a value the fields are those of the branch it is in, a list or map whole.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { holds } from "../src/cond.ts"
import { lint } from "../src/lint.ts"
import { compileState, fieldMeta } from "../src/state.ts"
import { chat } from "./cards/index.ts"

const bands = [
  { id: "low", min: 0, label: "垂危" },
  { id: "ok", min: 5, label: "尚可" },
]
const hp = { type: "integer", minimum: 0, maximum: 10, "x-bands": bands }
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})
const schema = obj(
  {
    boss: {
      anyOf: [obj({ hp, lair: { type: "string", "x-hidden": true } }, ["hp"]), { type: "null" }],
      "x-group": "敌",
    },
    gear: {
      anyOf: [
        obj({ kind: { const: "sword" }, edge: { type: "string" } }, ["kind"]),
        obj({ kind: { const: "bow" }, arrows: hp }, ["kind"]),
      ],
    },
    party: { type: "array", items: obj({ name: { type: "string" }, hp }, ["name"]) },
    trust: { type: "object", additionalProperties: { ...hp, "x-label": "信任" } },
    log: { type: "array", items: { type: "string" }, "x-label": "纪事" },
  },
  ["boss", "gear", "party", "trust", "log"],
)
const initial = { boss: null, gear: { kind: "sword" }, party: [], trust: {}, log: [] }
const compiled = compileState({ schema, initial })
const paths = (fs: readonly { pointer: string }[]) => fs.map((f) => f.pointer)

test("on the schema alone a field inside a nullable object, a union branch, a list's items or a map's values is a field", () => {
  assert.deepEqual(paths(compiled.listFields()), [
    "/boss/hp",
    "/boss/lair",
    "/gear/kind",
    "/gear/edge",
    "/gear/arrows",
    "/party/*/name",
    "/party/*/hp",
    "/trust/*",
    "/log/*",
  ])
  const by = new Map(compiled.listFields().map((f) => [f.pointer, f]))
  assert.equal(by.get("/boss/hp")?.annotations.group, "敌", "a field takes the group of the place it lies under")
  assert.equal(by.get("/boss/lair")?.annotations.hidden, true)
  assert.deepEqual(by.get("/gear/arrows")?.annotations.bands, bands)
  assert.deepEqual(by.get("/gear/kind")?.enumValues, ["sword", "bow"], "a path several branches declare is one field")
  assert.equal(by.get("/party/*/hp")?.max, 10)
  assert.equal(by.get("/trust/*")?.annotations.label, "信任")
  assert.equal(by.get("/log/*")?.annotations.label, "纪事", "an item takes its list's label when it has none")
})

test("fieldMeta reads a field's band in a nullable object, a branch, a list item and a map value", () => {
  const state = {
    boss: { hp: 7 },
    gear: { kind: "bow", arrows: 2 },
    party: [{ name: "阿青", hp: 9 }],
    trust: { 李母: 1 },
  }
  const meta = fieldMeta(compiled, state)
  assert.equal(meta["/boss/hp"]?.band, "ok")
  assert.equal(meta["boss.hp"]?.bandLabel, "尚可")
  assert.equal(meta["/gear/arrows"]?.band, "low")
  assert.equal(meta["/party/0/hp"]?.band, "ok")
  assert.equal(meta["/party/0/hp"]?.ratio, 0.9)
  assert.equal(meta["/trust/李母"]?.band, "low")
  assert.equal(meta["/trust/李母"]?.label, "信任")
  assert.equal(meta["/party/*/hp"], undefined, "a pattern is no key a Cond reads")
  const scope = { state, meta, derived: {} }
  assert.equal(holds({ path: "boss.hp", band: "ok" }, scope), true)
  assert.equal(holds({ path: "party.0.hp", band: "ok" }, scope), true)
  assert.equal(holds({ path: "trust.李母", band: "low" }, scope), true)
  // a field of a branch the state is not in has its label and no band
  assert.equal(fieldMeta(compiled, initial)["/boss/hp"]?.band, undefined)
})

test("on a value the fields are those of the branch it is in, a list or a map one field", () => {
  assert.deepEqual(paths(compiled.fieldsAt(initial)), ["/boss", "/gear/kind", "/gear/edge", "/party", "/trust", "/log"])
  const state = { ...initial, boss: { hp: 7 }, gear: { kind: "bow", arrows: 2 }, party: [{ name: "阿青", hp: 9 }] }
  const at = compiled.fieldsAt(state)
  assert.deepEqual(paths(at), ["/boss/hp", "/boss/lair", "/gear/kind", "/gear/arrows", "/party", "/trust", "/log"])
  assert.equal(at[0].annotations.group, "敌")
  assert.equal(at[0].kind, "integer")
})

const { heading: _heading, ...plain } = chat
const card = (s: Record<string, unknown>, extra: Partial<Card> = {}): Card => ({
  ...plain,
  greetings: [{ text: "The hall." }],
  state: { schema: s, initial: {} },
  ...extra,
})
const badBand = { type: "string", "x-bands": bands }
const rules = (c: Card, rule: string) =>
  lint(c)
    .filter((d) => d.rule === rule)
    .map((d) => d.path)

test("the band lint checks a band in a nullable object, a branch, a list item and a map value", () => {
  assert.deepEqual(rules(card(obj({ boss: { anyOf: [obj({ hp: badBand }), { type: "null" }] } })), "bad-band"), [
    "state.schema.properties.boss.properties.hp.x-bands",
  ])
  assert.deepEqual(
    rules(
      card(obj({ gear: { anyOf: [obj({ kind: { const: "a" } }), obj({ kind: { const: "b" }, n: badBand })] } })),
      "bad-band",
    ),
    ["state.schema.properties.gear.properties.n.x-bands"],
  )
  assert.deepEqual(rules(card(obj({ party: { type: "array", items: obj({ hp: badBand }) } })), "bad-band"), [
    "state.schema.properties.party.items.properties.hp.x-bands",
  ])
  assert.deepEqual(rules(card(obj({ trust: { type: "object", additionalProperties: badBand } })), "bad-band"), [
    "state.schema.properties.trust.additionalProperties.x-bands",
  ])
})

test("the dead-field lint sees a hidden field in a nullable object, a branch, a list item and a map value", () => {
  const secret = { type: "string", "x-hidden": true }
  const s = obj({
    boss: { anyOf: [obj({ lair: secret }), { type: "null" }] },
    gear: { anyOf: [obj({ kind: { const: "a" } }), obj({ kind: { const: "b" }, rune: secret })] },
    party: { type: "array", items: obj({ oath: secret }) },
    trust: { type: "object", additionalProperties: secret },
  })
  assert.deepEqual(rules(card(s), "dead-field"), [
    "state.schema.properties.boss.properties.lair",
    "state.schema.properties.gear.properties.rune",
    "state.schema.properties.party.items.properties.oath",
    "state.schema.properties.trust.additionalProperties",
  ])
  const read = card(s, {
    fiction: [
      { id: "a", text: "a", when: { path: "boss.lair", is: "x" } },
      { id: "b", text: "b", when: { path: "gear.rune", is: "x" } },
      { id: "c", text: "c", when: { path: "party.0.oath", is: "x" } },
      { id: "d", text: "d", when: { path: "trust.李母", is: "x" } },
    ],
  })
  assert.deepEqual(rules(read, "dead-field"), [], "a read of one item reads the field its items share")
})
