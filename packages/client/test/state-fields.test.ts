import { test } from "vite-plus/test"
// A card's state as the workshop reads it and writes its words back (src/state-fields.ts).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { compileState, type StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { parseCard } from "@effect-tavern/runtime/support/author.ts"
import { cardNames, loadCard } from "../../runtime/test/cards/index.ts"
import { cardOf, manuscriptOf, same } from "../src/manuscript.ts"
import { stateFields, takesPrompt, wordedState, type StateField } from "../src/state-fields.ts"

const root = resolve(import.meta.dirname, "../../..")
const shipped = [
  "samples/ferry/ferry.yaml",
  "samples/life-of-pi/life-of-pi.yaml",
  ...["starter", "interlude", "inline-strip", "status-view", "stream-letters", "stage-caravan"].map(
    (name) => `skills/card-author/examples/${name}.yaml`,
  ),
]
const cards = async (): Promise<[string, Card][]> => [
  ...shipped.map((path): [string, Card] => {
    const { card, diagnostics } = validateCard(parseCard(readFileSync(resolve(root, path), "utf8")))
    assert.ok(card, `${path}: ${JSON.stringify(diagnostics)}`)
    return [path, card]
  }),
  ...(await Promise.all(cardNames.map(async (name): Promise<[string, Card]> => [name, await loadCard(name)]))),
]

/** Every shape a schema may take, its words and marks in odd places. */
const spec: StateSpec = {
  schema: {
    type: "object",
    "x-note": { kept: true },
    $defs: {
      mood: { enum: ["calm", "wary"], "x-prompt": "How the last line left her." },
      foe: {
        type: "object",
        properties: {
          hp: { type: "integer", minimum: 0, "x-authority": "logic", default: 3 },
          kin: { $ref: "#/$defs/foe" },
        },
      },
    },
    required: ["tide", "boat"],
    properties: {
      tide: {
        "x-prompt": "The water at the steps.",
        type: "integer",
        minimum: 0,
        maximum: 3,
        "x-bands": [{ id: "low", min: 0, label: "Low" }],
        "x-custom": [1, { a: null }],
      },
      boat: {
        type: "object",
        "x-label": "The boat",
        "x-prompt": "Where it lies.",
        properties: { moor: { enum: ["bank", "stream"], title: "Mooring" }, aboard: { type: "boolean" } },
        required: ["moor"],
      },
      scene: { type: "object", properties: { place: { type: "string" } } },
      mood: { $ref: "#/$defs/mood" },
      purse: { type: "integer", "x-authority": "logic", "x-label": "Purse" },
      vault: { type: "object", "x-authority": "logic", properties: { gold: { type: "number", "x-hidden": true } } },
      dice: { type: "array", items: { type: "integer", "x-authority": "logic" } },
      dead: { type: "string", "x-authority": "logic", "x-prompt": "Said to no one." },
      party: { type: "array", items: { type: "object", properties: { name: { type: "string" } } } },
      trust: { type: "object", additionalProperties: { type: "integer", "x-prompt": "Deeds, not words." } },
      boss: { anyOf: [{ $ref: "#/$defs/foe" }, { type: "null" }] },
      either: { type: ["string", "integer", "null"] },
      note: { type: ["string", "null"] },
    },
  },
  initial: { tide: 1, boat: { moor: "bank", aboard: false }, party: [], note: null },
}
const field = (id: string, state = spec): StateField => {
  const found = stateFields(state).find((f) => f.id === id)
  assert.ok(found, `${id} is a field`)
  return found
}
const asRead = (f: StateField) => ({ label: f.label ?? "", prompt: f.prompt ?? "" })

test("every field the runtime reads of a shipped card's state is one of the workshop's", async () => {
  for (const [name, card] of await cards()) {
    const ids = new Set(stateFields(card.state).map((f) => f.id))
    for (const { pointer } of card.state ? compileState(card.state).listFields() : [])
      // a plain item of a list or a map is told by the list
      assert.ok(ids.has(pointer) || ids.has(pointer.replace(/\/\*$/, "")), `${name}: ${pointer}`)
  }
})

test("a field says its name, its shape, its start and who writes it", () => {
  assert.deepEqual(
    stateFields(spec).map((f) => [f.path, f.name, f.kind, f.initial, f.logic]),
    [
      ["tide", "tide", "number", 1, false],
      ["boat", "The boat", "object", undefined, false],
      ["boat.moor", "Mooring", "enum", "bank", false],
      ["boat.aboard", "boat.aboard", "boolean", false, false],
      ["scene.place", "scene.place", "string", undefined, false],
      ["mood", "mood", "enum", undefined, false],
      ["purse", "Purse", "number", undefined, true],
      ["vault.gold", "vault.gold", "number", undefined, true],
      ["dice", "dice", "array", undefined, true],
      ["dead", "dead", "string", undefined, true],
      ["party", "party", "array", undefined, false],
      ["party.*.name", "party.*.name", "string", undefined, false],
      ["trust", "trust", "map", undefined, false],
      ["trust.*", "trust.*", "number", undefined, false],
      ["boss.hp", "boss.hp", "number", undefined, true],
      ["either", "either", "mixed", undefined, false],
      ["note", "note", "string", undefined, false],
    ],
  )
  assert.deepEqual([field("/tide").min, field("/tide").max], [0, 3])
  assert.deepEqual(field("/boat/moor").options, ["bank", "stream"])
  assert.equal(field("/mood").prompt, "How the last line left her.")
  assert.ok(field("/vault/gold").hidden)
  assert.deepEqual(stateFields(undefined), [])
})

test("a field card.logic alone writes takes no new guidance, for record is never offered it", () => {
  assert.deepEqual(
    stateFields(spec)
      .filter((f) => !takesPrompt(f))
      .map((f) => f.path),
    ["purse", "vault.gold", "dice", "boss.hp"],
  )
})

test("a state left as it was read is the same state, field by field and card by card", async () => {
  for (const f of stateFields(spec)) assert.equal(wordedState(spec, f, asRead(f)), spec)
  for (const [name, card] of await cards()) {
    const m = manuscriptOf(card)
    assert.ok(same(cardOf(card, m), card), name)
    for (const f of stateFields(card.state)) {
      const state = wordedState(m.state!, f, asRead(f))
      assert.ok(same(cardOf(card, { ...m, state }), card), `${name}: ${f.path}`)
    }
  }
})

test("a word edited on any shipped card moves that word alone, and put back gives the card back", async () => {
  for (const [name, card] of await cards()) {
    const m = manuscriptOf(card)
    for (const f of stateFields(card.state).filter((f) => f.prompt !== undefined)) {
      const state = wordedState(m.state!, f, { ...asRead(f), prompt: "Another rule." })
      const next = cardOf(card, { ...m, state })
      assert.equal(
        JSON.stringify(next),
        JSON.stringify(card).replace(`"x-prompt":${JSON.stringify(f.prompt)}`, '"x-prompt":"Another rule."'),
        `${name}: ${f.path}`,
      )
      assert.deepEqual(validateCard(next).diagnostics, validateCard(card).diagnostics)
      const back = wordedState(state, field(f.id, state), asRead(f))
      assert.ok(same(cardOf(card, { ...m, state: back }), card), `${name}: ${f.path}`)
    }
  }
})

test("a new word joins its field, a blank one leaves it, and neither touches another key", () => {
  const named = wordedState(spec, field("/tide"), { label: " Tide ", prompt: "The water at the steps." })
  const { tide } = named.schema.properties as Record<string, object>
  assert.deepEqual(Object.keys(tide), ["x-prompt", "type", "minimum", "maximum", "x-bands", "x-custom", "x-label"])
  assert.equal(field("/tide", named).label, "Tide")
  assert.equal(named.initial, spec.initial)
  const cleared = wordedState(named, field("/tide", named), { label: "  ", prompt: "The water at the steps." })
  assert.equal(JSON.stringify(cleared), JSON.stringify(spec))
  const silent = wordedState(spec, field("/boat"), { label: "The boat", prompt: "" })
  assert.ok(!("x-prompt" in (silent.schema.properties as Record<string, object>).boat))
})

test("words are written where the runtime reads them: a reference's in its definition, an item's in its list", () => {
  const written = (id: string) => wordedState(spec, field(id), { label: "Named", prompt: "Judge it so." })
  const read = (state: StateSpec, id: string) => {
    const { label, prompt } = compileState(state, false)
      .listFields()
      .find((f) => f.pointer === id)!.annotations
    return { label, prompt }
  }
  for (const id of ["/mood", "/trust/*", "/party/*/name", "/scene/place"])
    assert.deepEqual(read(written(id), id), { label: "Named", prompt: "Judge it so." }, id)
  assert.deepEqual(written("/mood").schema.properties, spec.schema.properties)
  const boss = wordedState(spec, field("/boss/hp"), { label: "Its strength", prompt: "" })
  assert.equal(read(boss, "/boss/hp").label, "Its strength")
  const { anyOf } = (boss.schema.properties as Record<string, { anyOf: unknown }>).boss
  assert.ok(Array.isArray(anyOf))
})

test("a union's branch keeps its place when a word inside it is edited", () => {
  const state: StateSpec = {
    schema: {
      type: "object",
      properties: { foe: { anyOf: [{ type: "null" }, { type: "object", properties: { hp: { type: "integer" } } }] } },
    },
    initial: { foe: null },
  }
  const next = wordedState(state, field("/foe/hp", state), { label: "", prompt: "Blows landed." })
  assert.deepEqual(next.schema.properties, {
    foe: {
      anyOf: [
        { type: "null" },
        { type: "object", properties: { hp: { type: "integer", "x-prompt": "Blows landed." } } },
      ],
    },
  })
})

test("the manuscript carries the state into the card, and none to a card without one", () => {
  const card: Card = { id: CardId.make("c"), fiction: [], greetings: [], lore: [], guard: [], state: spec }
  const { state: _, ...bare } = card
  assert.ok(!("state" in manuscriptOf(bare)) && !("state" in cardOf(bare, manuscriptOf(bare))))
  assert.equal(cardOf(card, manuscriptOf(card)).state, spec)
})
