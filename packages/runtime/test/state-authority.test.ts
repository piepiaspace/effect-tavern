// "x-authority": "logic" on a leaf inside a container no one marked: the container is the writer's (record, the
// player), the leaf card.logic's while the container lives (state-authority.ts). A write by anyone but card.logic is
// completed by the harness: an owned place it brings into being takes its default, one it rewrites keeps its value, and a
// value it supplies that differs is refused by name. Arrays have no identity: a draft keeps item i's owned values at i,
// an explicit op moves an item with its own. The record output schema and the lint read the same marks on the schema.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { JsonPatch, Schema } from "effect"
import { validateSetFieldPatches } from "../src/capabilities/world.ts"
import { lint } from "../src/lint.ts"
import { withoutLogicOwned } from "../src/partial-json-schema.ts"
import { compileState, StateError } from "../src/state.ts"
import { completeDraft, unmarkedLogicWrites } from "../src/state-authority.ts"
import { initial, obj, owned, schema } from "./cards/beasts.ts"
import { chat } from "./cards/index.ts"

const compiled = compileState({ schema, initial })
const at = (patch: Record<string, unknown>): Schema.Json => ({ ...initial, ...patch })
const set = (before: Record<string, unknown>, ...ops: JsonPatch.JsonPatchOperation[]) =>
  validateSetFieldPatches(compiled, at(before), ops)
const refusedBy =
  (field: RegExp, why = /card\.logic alone/) =>
  (e: unknown) =>
    e instanceof StateError && field.test(e.message) && why.test(e.message)

test("a nullable object the player brings into being: its required owned field takes its default, never the player's", () => {
  const boss = { op: "replace", path: "/boss" } as const
  assert.deepEqual(set({}, { ...boss, value: { name: "Wolf" } }).state, at({ boss: { name: "Wolf", hp: 100 } }))
  assert.deepEqual(
    set({}, { ...boss, value: { name: "Wolf", hp: 100 } }).state,
    at({ boss: { name: "Wolf", hp: 100 } }),
  )
  assert.throws(() => set({}, { ...boss, value: { name: "Wolf", hp: 9 } }), refusedBy(/boss\.hp/))
})

test("a container rewritten whole keeps its owned value; set to null, it takes the value with it", () => {
  const boss = { name: "Wolf", hp: 9 }
  const replace = (value: Schema.Json) => set({ boss }, { op: "replace", path: "/boss", value })
  assert.deepEqual(replace({ name: "Old Wolf" }).state, at({ boss: { name: "Old Wolf", hp: 9 } }))
  const restated = replace({ hp: 9, name: "Old Wolf" })
  assert.deepEqual(restated.state, at({ boss: { name: "Old Wolf", hp: 9 } }))
  // the owned value it restated was never the player's: what is kept writes the name alone
  assert.deepEqual(restated.patches, [{ op: "replace", path: "/boss", value: { name: "Old Wolf" } }])
  assert.throws(() => replace({ name: "Wolf", hp: 3 }), refusedBy(/boss\.hp/))
  assert.deepEqual(replace(null).state, at({ boss: null }))
  // the leaf itself: restated it changes nothing and is not kept; moved or removed it is refused
  const same = set({ boss }, { op: "replace", path: "/boss/hp", value: 9 })
  assert.deepEqual([same.state, same.patches], [at({ boss }), []])
  assert.throws(() => set({ boss }, { op: "replace", path: "/boss/hp", value: 3 }), refusedBy(/boss\.hp/))
  assert.throws(() => set({ boss }, { op: "remove", path: "/boss/hp" }), refusedBy(/boss\.hp/))
})

test("a union's branch: leaving the branch that owns a field discards it; entering it brings the default", () => {
  const wolf = { kind: "wolf", fangs: 5 }
  assert.deepEqual(
    set({ form: wolf }, { op: "replace", path: "/form", value: { kind: "man", mood: "calm" } }).state,
    at({ form: { kind: "man", mood: "calm" } }),
  )
  assert.deepEqual(
    set({}, { op: "replace", path: "/form", value: { kind: "wolf" } }).state,
    at({ form: { kind: "wolf", fangs: 2 } }),
  )
  assert.throws(
    () => set({}, { op: "replace", path: "/form", value: { kind: "wolf", fangs: 5 } }),
    refusedBy(/form\.fangs/),
  )
  assert.deepEqual(
    set({ form: wolf }, { op: "replace", path: "/note", value: "howl" }).state,
    at({ form: wolf, note: "howl" }),
  )
})

test("an array's items: an explicit op moves an item with its owned value; an added item takes its default", () => {
  const enemies = [
    { name: "a", hp: 1 },
    { name: "b", hp: 2 },
  ]
  const removed = set({ enemies }, { op: "remove", path: "/enemies/0" })
  assert.deepEqual(removed.state, at({ enemies: [enemies[1]] }))
  assert.deepEqual(removed.patches, [{ op: "remove", path: "/enemies/0" }])
  assert.deepEqual(
    set({ enemies }, { op: "add", path: "/enemies/-", value: { name: "c" } }).state,
    at({ enemies: [...enemies, { name: "c", hp: 10 }] }),
  )
  assert.deepEqual(
    set({ enemies }, { op: "add", path: "/enemies/0", value: { name: "z" } }).state,
    at({ enemies: [{ name: "z", hp: 10 }, ...enemies] }),
  )
  assert.throws(
    () => set({ enemies }, { op: "add", path: "/enemies/-", value: { name: "c", hp: 5 } }),
    refusedBy(/enemies\.2\.hp/),
  )
  assert.throws(() => set({ enemies }, { op: "replace", path: "/enemies/0/hp", value: 4 }), refusedBy(/enemies\.0\.hp/))
})

test("a map whose values are owned: a key is added with its default and removed by anyone; its value is never moved", () => {
  const counters = { a: 1 }
  assert.deepEqual(
    set({ counters }, { op: "add", path: "/counters/b", value: 0 }).state,
    at({ counters: { a: 1, b: 0 } }),
  )
  assert.throws(() => set({ counters }, { op: "add", path: "/counters/b", value: 4 }), refusedBy(/counters\.b/))
  assert.deepEqual(set({ counters }, { op: "remove", path: "/counters/a" }).state, at({ counters: {} }))
  assert.throws(() => set({ counters }, { op: "replace", path: "/counters/a", value: 2 }), refusedBy(/counters\.a/))
})

test("a draft keeps item i's owned values at i and gives new items their defaults; one that shortens or moves them is refused", () => {
  const enemies = [
    { name: "a", hp: 1 },
    { name: "b", hp: 2 },
  ]
  const boss = { name: "Wolf", hp: 9 }
  const base = at({ enemies, boss })
  // single-shot record's draft, owned values left out, merged over the state
  assert.deepEqual(
    completeDraft(compiled, base, at({ enemies: [{ name: "A" }, { name: "b" }, { name: "c" }], boss: null })),
    at({ enemies: [{ name: "A", hp: 1 }, enemies[1], { name: "c", hp: 10 }], boss: null }),
  )
  // Code Mode's whole state, owned values carried as they were
  assert.deepEqual(completeDraft(compiled, base, base), base)
  assert.throws(
    () => completeDraft(compiled, base, at({ enemies: [enemies[1]], boss })),
    refusedBy(/enemies/, /shortens or reorders/),
  )
  assert.throws(
    () => completeDraft(compiled, base, at({ enemies: [enemies[1], enemies[0]], boss })),
    refusedBy(/enemies\.0\.hp, enemies\.1\.hp/, /no identity/),
  )
})

test("what card.logic changed outside its marks names the unmarked writes, through every composite kind", () => {
  const before = at({ boss: { name: "W", hp: 3 }, counters: { a: 1 } })
  const after = at({ boss: { name: "W", hp: 1 }, counters: { a: 2 }, note: "hit" })
  assert.deepEqual(unmarkedLogicWrites(compiled, before, after), ["note"])
})

test("the record output schema leaves out what card.logic owns: a nested property, owned items, owned open keys, an owned branch", () => {
  const out = withoutLogicOwned({
    type: "object",
    properties: {
      ...schema.properties,
      rolls: { type: "array", items: owned() },
      phase: { anyOf: [{ type: "string" }, { type: "object", "x-authority": "logic" }] },
    },
  })
  const dig = (...keys: (string | number)[]) =>
    keys.reduce<unknown>((o, k) => (o as Record<string | number, unknown> | undefined)?.[k], out.properties)
  assert.deepEqual(dig("boss", "anyOf", 0, "properties"), { name: { type: "string" } })
  assert.deepEqual(dig("boss", "anyOf", 0, "required"), ["name"])
  assert.deepEqual(dig("enemies", "items", "properties"), { name: { type: "string" } })
  assert.equal(dig("counters", "additionalProperties"), false)
  assert.deepEqual(dig("form", "oneOf", 0, "properties"), { kind: { const: "wolf" } })
  assert.equal(dig("rolls"), undefined)
  assert.deepEqual(dig("phase", "anyOf"), [{ type: "string" }])
})

const rules = (s: Record<string, unknown>, init: Schema.Json, logic?: string) =>
  lint({ ...chat, state: { schema: s, initial: init }, ...(logic && { logic }) }).filter((d) =>
    d.rule.startsWith("logic-owned"),
  )

test("the lint sees a mark in each composite kind on a card whose logic writes nothing", () => {
  const marks = rules(schema, initial).filter((d) => d.rule === "logic-owned-unwritten")
  assert.deepEqual(marks.map((d) => d.path).toSorted(), [
    "state.schema.properties.boss.anyOf.0.properties.hp",
    "state.schema.properties.counters.additionalProperties",
    "state.schema.properties.enemies.items.properties.hp",
    "state.schema.properties.form.oneOf.0.properties.fangs",
  ])
  assert.ok(marks.some((d) => d.message.startsWith("enemies[].hp ")))
})

test("the lint: a required owned field with no default in a container others create is an error; one in a list's items a warning, once", () => {
  const bare = { type: "integer", "x-authority": "logic" }
  const s = {
    type: "object",
    $defs: { foe: obj({ name: { type: "string" }, hp: owned(10) }, ["name", "hp"]) },
    properties: {
      boss: { anyOf: [obj({ name: { type: "string" }, hp: bare }, ["name", "hp"]), { type: "null" }] },
      purse: obj({ gold: bare }, ["gold"]), // always there: the writer rewrites it, never brings it into being
      guarded: { anyOf: [{ ...obj({ hp: bare }, ["hp"]), "x-authority": "logic" }, { type: "null" }] },
      foes: { type: "array", items: { $ref: "#/$defs/foe" } },
      allies: { type: "array", items: { $ref: "#/$defs/foe" } },
    },
    required: ["boss", "purse", "guarded", "foes", "allies"],
  }
  const found = rules(
    s,
    { boss: null, purse: { gold: 0 }, guarded: null, foes: [], allies: [] },
    "export function act(s) { return { state: s } }",
  )
  assert.deepEqual(
    found.map((d) => [d.rule, d.level, d.path]),
    [
      ["logic-owned-uncreatable", "error", "state.schema.properties.boss.anyOf.0.properties.hp"],
      ["logic-owned-in-list", "warn", "state.schema.$defs.foe.properties.hp"],
    ],
  )
  assert.match(found[0].message, /^boss\.hp /)
  assert.match(found[1].message, /no identity/)
})
