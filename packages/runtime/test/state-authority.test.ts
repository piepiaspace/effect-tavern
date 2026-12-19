// "x-authority": "logic" wherever the mark sits: a nullable object, an array's items, a dictionary's open keys, a union's
// branch. Authority is a check over values (state-authority.ts): after a write by anyone but card.logic, every place it
// owns holds what it held before; a place that held nothing holds nothing after. Record, its Code Mode and a player's
// edit read through the one guard; the record output schema and the lint see the same marks on the schema alone.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream, type Schema } from "effect"
import type { Card } from "../src/card.ts"
import { lint } from "../src/lint.ts"
import { withoutLogicOwned } from "../src/partial-json-schema.ts"
import { makeSession } from "../src/session.ts"
import { compileState, StateError } from "../src/state.ts"
import { refuseLogicWrites, unmarkedLogicWrites } from "../src/state-authority.ts"
import { committed, laid } from "../support/perform.ts"
import { plain } from "../support/rows.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { chat } from "./cards/index.ts"

const owned = { type: "integer", "x-authority": "logic" }
const schema = {
  type: "object",
  properties: {
    boss: {
      anyOf: [
        { type: "object", properties: { name: { type: "string" }, hp: owned }, required: ["name"] },
        { type: "null" },
      ],
    },
    enemies: {
      type: "array",
      items: { type: "object", properties: { name: { type: "string" }, hp: owned }, required: ["name"] },
    },
    counters: { type: "object", additionalProperties: owned },
    form: {
      oneOf: [
        { type: "object", properties: { kind: { const: "wolf" }, fangs: owned }, required: ["kind"] },
        { type: "object", properties: { kind: { const: "man" }, mood: { type: "string" } }, required: ["kind"] },
      ],
    },
    note: { type: "string" },
  },
  required: ["boss", "enemies", "counters", "form", "note"],
}
const initial = { boss: null, enemies: [], counters: {}, form: { kind: "man" }, note: "" }
const compiled = compileState({ schema, initial })
const at = (patch: Record<string, unknown>): Schema.Json => ({ ...initial, ...patch })
const passes = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  assert.doesNotThrow(() => refuseLogicWrites(compiled, at(before), at(after)))
const refused = (before: Record<string, unknown>, after: Record<string, unknown>, field: RegExp) =>
  assert.throws(
    () => refuseLogicWrites(compiled, at(before), at(after)),
    (e: unknown) => e instanceof StateError && field.test(e.message) && /card\.logic alone/.test(e.message),
  )

test("a nullable object: brought into being with its owned field left out, rewritten whole as it was; never its owned value", () => {
  passes({}, { boss: { name: "Wolf" } })
  refused({}, { boss: { name: "Wolf", hp: 9 } }, /boss\.hp/)
  const boss = { name: "Wolf", hp: 9 }
  passes({ boss }, { boss: { hp: 9, name: "Old Wolf" } }) // a parent replaced whole, its keys in another order
  refused({ boss }, { boss: { name: "Wolf", hp: 3 } }, /boss\.hp/)
  refused({ boss }, { boss: { name: "Wolf" } }, /boss\.hp/)
  refused({ boss }, { boss: null }, /boss\.hp/)
})

test("an array's items: an item added without its owned field; an owned value changed, dropped or shifted is refused", () => {
  const enemies = [
    { name: "a", hp: 1 },
    { name: "b", hp: 2 },
  ]
  passes({ enemies }, { enemies: [...enemies, { name: "c" }] })
  refused({ enemies }, { enemies: [...enemies, { name: "c", hp: 5 }] }, /enemies\.2\.hp/)
  refused({ enemies }, { enemies: [{ name: "a", hp: 4 }, enemies[1]] }, /enemies\.0\.hp/)
  refused({ enemies }, { enemies: [enemies[1]] }, /enemies\.0\.hp/)
})

test("a dictionary's open keys: every value owned, so none is added, changed or removed", () => {
  passes({ counters: { a: 1, b: 2 } }, { counters: { b: 2, a: 1 } })
  refused({ counters: { a: 1 } }, { counters: { a: 2 } }, /counters\.a/)
  refused({ counters: { a: 1 } }, { counters: { a: 1, b: 0 } }, /counters\.b/)
  refused({ counters: { a: 1 } }, { counters: {} }, /counters\.a/)
})

test("a union's branch, chosen by the value: leaving the branch that owns a field drops it; entering it brings none", () => {
  passes({ form: { kind: "man" } }, { form: { kind: "wolf" } })
  refused({ form: { kind: "man" } }, { form: { kind: "wolf", fangs: 2 } }, /form\.fangs/)
  refused({ form: { kind: "wolf", fangs: 2 } }, { form: { kind: "man", mood: "calm" } }, /form\.fangs/)
  passes({ form: { kind: "wolf", fangs: 2 } }, { form: { fangs: 2, kind: "wolf" }, note: "howl" })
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
      rolls: { type: "array", items: owned },
      phase: { anyOf: [{ type: "string" }, { type: "object", "x-authority": "logic" }] },
    },
  })
  const dig = (...keys: (string | number)[]) =>
    keys.reduce<unknown>((o, k) => (o as Record<string | number, unknown> | undefined)?.[k], out.properties)
  assert.deepEqual(dig("boss", "anyOf", 0, "properties"), { name: { type: "string" } })
  assert.deepEqual(dig("enemies", "items", "properties"), { name: { type: "string" } })
  assert.equal(dig("counters", "additionalProperties"), false)
  assert.deepEqual(dig("form", "oneOf", 0, "properties"), { kind: { const: "wolf" } })
  assert.equal(dig("rolls"), undefined)
  assert.deepEqual(dig("phase", "anyOf"), [{ type: "string" }])
})

test("the lint sees a mark in each composite kind on a card whose logic writes nothing", () => {
  const card: Card = { ...chat, state: { schema, initial } }
  const marks = lint(card).filter((d) => d.rule === "logic-owned-unwritten")
  assert.deepEqual(marks.map((d) => d.path).toSorted(), [
    "state.schema.properties.boss.anyOf.0.properties.hp",
    "state.schema.properties.counters.additionalProperties",
    "state.schema.properties.enemies.items.properties.hp",
    "state.schema.properties.form.oneOf.0.properties.fangs",
  ])
  assert.ok(marks.some((d) => d.message.startsWith("enemies[].hp ")))
})

const story = (reply: (phase: string) => FakeReply | undefined) => {
  const model = fake((o): FakeReply => {
    const doc = readStage(o)
    return reply(doc.phase) ?? defaultAnswer(doc)
  })
  const card: Card = { ...chat, state: { schema, initial } }
  const S = makeSession({ card, rows: () => plain, model: () => model, preparePure: bunPreparePure })
  return { S }
}

test("a player's edit: a parent replaced whole keeps its owned value and is kept as the change it makes; one that moves it is refused", () => {
  const { S } = story(() => undefined)
  const root = laid(S, {
    text: "A wolf.",
    patches: [{ op: "replace", path: "/boss", value: { name: "Wolf", hp: 9 } }],
  }).node!
  assert.throws(
    () =>
      committed(
        S.perform({
          kind: "setField",
          node: root.id,
          patches: [{ op: "replace", path: "/boss", value: { name: "Wolf", hp: 1 } }],
        }),
      ),
    /boss\.hp.*card\.logic alone/,
  )
  assert.throws(
    () =>
      committed(
        S.perform({ kind: "setField", node: root.id, patches: [{ op: "replace", path: "/boss", value: null }] }),
      ),
    /boss\.hp/,
  )
  committed(
    S.perform({
      kind: "setField",
      node: root.id,
      patches: [{ op: "replace", path: "/boss", value: { hp: 9, name: "Old Wolf" } }],
    }),
  )
  assert.deepEqual(S.node(root.id).state, at({ boss: { name: "Old Wolf", hp: 9 } }))
  // what is kept writes the name alone, never the owned value it left as it was
  assert.deepEqual(S.log.nodes.get(root.id)!.amendments?.at(-1), {
    kind: "setField",
    patches: [{ op: "replace", path: "/boss/name", value: "Old Wolf" }],
  })
})

test("record's draft that drops owned values through their parent array is refused, and the state keeps them", async () => {
  const { S } = story((phase) =>
    phase === "narrate"
      ? { text: "The pack thins." }
      : phase === "record"
        ? { text: JSON.stringify({ state: { enemies: [{ name: "b" }] } }) }
        : undefined,
  )
  const enemies = [
    { name: "a", hp: 1 },
    { name: "b", hp: 2 },
  ]
  const root = laid(S, { text: "Wolves.", patches: [{ op: "replace", path: "/enemies", value: enemies }] }).node!
  await Effect.runPromise(Stream.runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "Strike." } })))
  const head = S.node(S.log.head!)
  assert.match(String(head.turn.stages?.record?.error), /enemies\.0\.hp, enemies\.1\.hp: written by card\.logic alone/)
  assert.deepEqual(head.state, at({ enemies }))
})
