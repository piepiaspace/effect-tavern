// A path that runs through a union (a tagged variant, a nullable object) resolves where the value is (state.ts
// `resolvePointer` over state-walk.ts): on a state, through the branch each union on the way holds; on the schema alone,
// through every branch that could hold it. A write, the greeting's start fields and lint all read it so.
import { fake } from "@effect-tavern/provider"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { lint } from "../src/lint.ts"
import { makeSession } from "../src/session.ts"
import { compileState } from "../src/state.ts"
import { committed } from "../support/perform.ts"
import { chat } from "./cards/index.ts"

const branch = (kind: string, extra: Record<string, unknown>) => ({
  type: "object",
  properties: { kind: { const: kind }, ...extra },
  required: ["kind"],
  additionalProperties: false,
})
const state: NonNullable<Card["state"]> = {
  schema: {
    type: "object",
    properties: {
      gear: {
        anyOf: [
          branch("sword", { edge: { type: "string", "x-start": true } }),
          branch("bow", { arrows: { type: "integer", minimum: 0 } }),
        ],
      },
      boss: {
        anyOf: [
          { type: "object", properties: { hp: { type: "integer" } }, required: ["hp"], additionalProperties: false },
          { type: "null" },
        ],
      },
    },
    required: ["gear", "boss"],
  },
  initial: { gear: { kind: "sword" }, boss: null },
}

test("on a state a path goes through the branch its value is in; on the schema alone through every branch", () => {
  const compiled = compileState(state)
  const sword = { gear: { kind: "sword" }, boss: null }
  const bow = { gear: { kind: "bow" }, boss: null }
  assert.equal(compiled.resolvePointer("/gear/edge", sword)?.kind, "string")
  assert.equal(compiled.resolvePointer("/gear/edge", bow), undefined, "a bow has no edge")
  assert.equal(compiled.resolvePointer("/gear/arrows", bow)?.kind, "integer")
  assert.equal(compiled.resolvePointer("/gear/arrows")?.min, 0)
  assert.deepEqual(compiled.resolvePointer("/gear/kind")?.enumValues, ["sword", "bow"])
  // the place itself keeps its whole type: a write may switch the branch, or clear a nullable object
  assert.deepEqual(compiled.setAtPointer(sword, "/gear", { kind: "bow", arrows: 3 }), [
    { op: "replace", path: "/gear", value: { kind: "bow", arrows: 3 } },
  ])
  assert.equal(compiled.resolvePointer("/boss", sword)?.nullable, true)
  assert.equal(compiled.resolvePointer("/boss/hp", sword), undefined, "a boss that is null has no hp")
  assert.equal(compiled.resolvePointer("/boss/hp", { ...sword, boss: { hp: 3 } })?.kind, "integer")
})

const { heading: _heading, ...plain } = chat
const armory: Card = { ...plain, greetings: [{ text: "The armory." }], state }

test("a player's edit and their start fields reach a field of the branch the state is in, each op on what the last left", () => {
  const S = makeSession({ card: armory, rows: () => ({}), model: () => fake(() => ({ text: "" })) })
  const root = committed(S.perform({ kind: "greet", patches: [{ op: "add", path: "/gear/edge", value: "keen" }] }))
    .node!.id
  assert.deepEqual(S.node(root).state, { gear: { kind: "sword", edge: "keen" }, boss: null })
  committed(
    S.perform({
      kind: "setField",
      node: root,
      patches: [
        { op: "replace", path: "/gear", value: { kind: "bow" } },
        { op: "add", path: "/gear/arrows", value: 12 },
        { op: "replace", path: "/boss", value: { hp: 9 } },
        { op: "replace", path: "/boss/hp", value: 7 },
      ],
    }),
  )
  assert.deepEqual(S.node(root).state, { gear: { kind: "bow", arrows: 12 }, boss: { hp: 7 } })
})

test("lint reads a Cond and a greeting's patch through a union as play does", () => {
  const card: Card = {
    ...armory,
    greetings: [
      {
        text: "The range.",
        patches: [
          { op: "replace", path: "/gear", value: { kind: "bow", arrows: 2 } },
          { op: "replace", path: "/gear/arrows", value: 3 },
        ],
      },
    ],
    fiction: [
      { id: "archer", text: "An archer.", when: { path: "gear.kind", is: "bow" } },
      { id: "stocked", text: "A full quiver.", when: { path: "gear.arrows", op: "gte", value: 3 } },
    ],
  }
  assert.deepEqual(
    lint(card).filter((d) => d.rule.startsWith("state-")),
    [],
  )
})
