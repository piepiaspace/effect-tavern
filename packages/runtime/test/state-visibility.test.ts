// Visibility is a projection: what a source wrote is shown with every place marked "x-hidden" taken out of it, the
// visible siblings of a value written whole kept (projection.ts `sourcesAt`, state-walk.ts `visibleOps`), the way a
// whole state is (`visibleState`).
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Turn } from "../src/journal.ts"
import { sourcesAt } from "../src/projection.ts"
import { compileState } from "../src/state.ts"
import { visibleOps } from "../src/state-walk.ts"

const compiled = compileState({
  schema: {
    type: "object",
    properties: {
      npc: {
        type: "object",
        properties: { mood: { type: "string" }, secretRoute: { type: "string", "x-hidden": true } },
      },
      foes: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, plan: { type: "string", "x-hidden": true } } },
      },
      ward: {
        anyOf: [
          {
            type: "object",
            properties: { level: { type: "integer", minimum: 0 }, key: { type: "string", "x-hidden": true } },
            required: ["level"],
          },
          { type: "null" },
        ],
      },
      vault: { type: "string", "x-hidden": true },
    },
  },
  initial: {},
})

test("a source that writes a parent whole shows its visible children and none of its hidden ones", () => {
  const turn = {
    record: {
      patches: [
        { op: "replace", path: "/npc", value: { mood: "wary", secretRoute: "the well" } },
        { op: "add", path: "/foes/-", value: { name: "Ash", plan: "betray" } },
        { op: "replace", path: "/ward", value: { level: 2, key: "rune" } },
        { op: "replace", path: "/npc/secretRoute", value: "the cellar" },
        { op: "add", path: "/vault", value: "gold" },
        { op: "remove", path: "/npc/mood" },
      ],
      events: [],
    },
  } as unknown as Turn
  assert.deepEqual(sourcesAt({ turn }, compiled).sources?.[0].patches, [
    { op: "replace", path: "/npc", value: { mood: "wary" } },
    { op: "add", path: "/foes/-", value: { name: "Ash" } },
    { op: "replace", path: "/ward", value: { level: 2 } },
    { op: "remove", path: "/npc/mood" },
  ])
})

test("a whole state hides a field inside a union branch with a constrained number", () => {
  assert.deepEqual(compiled.visibleState({ ward: { level: 1, key: "rune" }, foes: [{ name: "Ash", plan: "x" }] }), {
    ward: { level: 1 },
    foes: [{ name: "Ash" }],
  })
})

test("a value written whole at a union keeps what its own branch shows, whatever another branch hides", () => {
  const form = compileState({
    schema: {
      type: "object",
      properties: {
        form: {
          oneOf: [
            {
              type: "object",
              properties: { kind: { const: "wolf" }, note: { type: "string", "x-hidden": true } },
              required: ["kind"],
            },
            { type: "object", properties: { kind: { const: "man" }, note: { type: "string" } }, required: ["kind"] },
          ],
        },
      },
    },
    initial: {},
  })
  const write = (value: Record<string, string>) =>
    visibleOps(form.representation, [{ op: "replace", path: "/form", value }])
  assert.deepEqual(write({ kind: "man", note: "hello" }), [
    { op: "replace", path: "/form", value: { kind: "man", note: "hello" } },
  ])
  assert.deepEqual(write({ kind: "wolf", note: "hunt" }), [{ op: "replace", path: "/form", value: { kind: "wolf" } }])
})
