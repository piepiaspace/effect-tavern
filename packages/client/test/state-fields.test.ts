// A card's state as the workshop reads it and writes its words back (src/state-fields.ts).
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { canonicalJson } from "@effect-tavern/runtime/src/canonical-json.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { threeWayMerge } from "@effect-tavern/runtime/src/catalog/merge.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { compileState, type StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { parseCard } from "@effect-tavern/runtime/support/author.ts"
import { cardNames, loadCard } from "../../runtime/test/cards/index.ts"
import { cardOf, manuscriptOf, same } from "../src/manuscript.ts"
import { stateFields, takesPrompt, wordedState, type StateField } from "../src/state-fields.ts"

type Json = Record<string, unknown>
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
/** An entry's source as the slice of the card it is. */
const slice = (f: StateField) => JSON.parse(f.source) as { key?: string; schema: Json; initial?: unknown; $defs?: Json }
const asRead = (f: StateField) => ({ label: f.label ?? f.name, prompt: f.prompt ?? "" })

test("a card's state is its top entries, in the schema's order, and nothing under them", async () => {
  for (const [name, card] of await cards())
    assert.deepEqual(
      stateFields(card.state).map((f) => f.path),
      Object.keys(card.state?.schema.properties ?? {}),
      name,
    )
  const byName = new Map(await cards())
  const names = (name: string) => stateFields(byName.get(name)!.state).map((f) => f.name)
  assert.deepEqual(names("ri"), ["好感度", "恋人", "哥哥", "教堂景况"])
  assert.deepEqual(names("samples/ferry/ferry.yaml"), ["潮位", "天气", "渡船状态"])
})

test("an entry says its name, its shape, its start and who writes it", () => {
  assert.deepEqual(
    stateFields(spec).map((f) => [f.path, f.name, f.kind, f.initial, f.logic]),
    [
      ["tide", "tide", "number", 1, false],
      ["boat", "The boat", "object", undefined, false],
      ["scene", "scene", "object", undefined, false],
      ["mood", "mood", "enum", undefined, false],
      ["purse", "Purse", "number", undefined, true],
      ["vault", "vault", "object", undefined, true],
      ["dice", "dice", "array", undefined, true],
      ["dead", "dead", "string", undefined, true],
      ["party", "party", "array", undefined, false],
      ["trust", "trust", "map", undefined, false],
      ["boss", "boss", "object", undefined, false],
      ["either", "either", "mixed", undefined, false],
      ["note", "note", "string", undefined, false],
    ],
  )
  assert.deepEqual([field("/tide").min, field("/tide").max], [0, 3])
  assert.equal(field("/mood").prompt, "How the last line left her.")
  assert.deepEqual(stateFields(undefined), [])
})

test("a state behind a reference is its definition's entries, and one with no properties a single entry", () => {
  const behind: StateSpec = {
    schema: {
      $ref: "#/$defs/world",
      $defs: { world: { type: "object", properties: { tide: { type: "integer", "x-prompt": "The water." } } } },
    },
    initial: { tide: 1 },
  }
  assert.deepEqual(
    stateFields(behind).map((f) => [f.id, f.prompt, f.initial]),
    [["/tide", "The water.", 1]],
  )
  const reworded = wordedState(behind, field("/tide", behind), { label: "Tide", prompt: "The water." })
  assert.deepEqual(reworded.schema, {
    $ref: "#/$defs/world",
    $defs: {
      world: {
        type: "object",
        properties: { tide: { type: "integer", "x-prompt": "The water.", "x-label": "Tide" } },
      },
    },
  })
  const trust: StateSpec = {
    schema: {
      type: "object",
      "x-prompt": "Who trusts you.",
      additionalProperties: { $ref: "#/$defs/score" },
      $defs: { score: { type: "integer" }, unused: { type: "string" } },
    },
    initial: { keeper: 2 },
  }
  const [whole, ...rest] = stateFields(trust)
  assert.ok(!rest.length)
  assert.deepEqual([whole.id, whole.path, whole.kind, whole.prompt], ["", "", "map", "Who trusts you."])
  assert.deepEqual(slice(whole), {
    schema: { type: "object", additionalProperties: { $ref: "#/$defs/score" } },
    initial: { keeper: 2 },
    $defs: { score: { type: "integer" } },
  })
  assert.equal(wordedState(trust, whole, { label: "", prompt: "Deeds." }).schema["x-prompt"], "Deeds.")
})

test("an entry's source is the rest of it: its key, its schema without its own two texts, its start, what it refers to", async () => {
  const { state } = await loadCard("ri")
  assert.deepEqual(slice(field("/church", state)), {
    key: "church",
    schema: {
      type: "object",
      properties: {
        place: { enum: ["教堂", "小镇街道", "面包房", "市场", "诊所", "池边"], "x-label": "地点" },
        time: { enum: ["清晨", "午后", "黄昏", "夜晚"], "x-label": "时段" },
        attire: { enum: ["圣女礼装", "米色针织私服", "淡粉约会连衣裙"], "x-label": "着装" },
        note: { type: "string", "x-label": "氛围摘记" },
      },
      required: ["place", "time", "attire", "note"],
    },
    initial: (state!.initial as Json).church,
  })
  const defs = spec.schema.$defs as Record<string, Json>
  // a reference's own texts are its definition's, and go from there
  assert.deepEqual(slice(field("/mood")), {
    key: "mood",
    schema: { $ref: "#/$defs/mood" },
    $defs: { mood: { enum: ["calm", "wary"] } },
  })
  // a definition that holds itself is drawn once
  assert.deepEqual(slice(field("/boss")), {
    key: "boss",
    schema: { anyOf: [{ $ref: "#/$defs/foe" }, { type: "null" }] },
    $defs: { foe: defs.foe },
  })
  assert.deepEqual(slice(field("/trust")).schema, (spec.schema.properties as Json).trust)
  assert.ok("initial" in slice(field("/note")) && slice(field("/note")).initial === null)
})

test("an entry card.logic alone writes takes no new guidance, for record is never offered it", () => {
  assert.deepEqual(
    stateFields(spec)
      .filter((f) => !takesPrompt(f))
      .map((f) => f.path),
    ["purse", "vault", "dice"],
  )
  const sealed: StateSpec = { ...spec, schema: { ...spec.schema, "x-authority": "logic" } }
  assert.ok(stateFields(sealed).every((f) => f.logic))
})

test("a state left as it was read is the same state, entry by entry and card by card", async () => {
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

test("words are written where the runtime reads them: a reference's in its definition, a union's in its branch", () => {
  const written = (id: string) => wordedState(spec, field(id), { label: "Named", prompt: "Judge it so." })
  const read = (state: StateSpec, id: string) => {
    const { label, prompt } = compileState(state, false)
      .listFields()
      .find((f) => f.pointer === id)!.annotations
    return { label, prompt }
  }
  for (const id of ["/mood", "/tide", "/either"])
    assert.deepEqual(read(written(id), id), { label: "Named", prompt: "Judge it so." }, id)
  assert.deepEqual(written("/mood").schema.properties, spec.schema.properties)
  const foe = { type: "object", "x-label": "The foe", properties: { hp: { type: "integer" } } }
  const state: StateSpec = {
    schema: { type: "object", $defs: { foe }, properties: { foe: { allOf: [{ $ref: "#/$defs/foe" }] } } },
    initial: { foe: { hp: 1 } },
  }
  const next = wordedState(state, field("/foe", state), { label: "Its shadow", prompt: "" })
  assert.deepEqual(next.schema.$defs, { foe: { ...foe, "x-label": "Its shadow" } })
  assert.deepEqual(next.schema.properties, state.schema.properties)
})

test("the manuscript carries the state into the card, and none to a card without one", () => {
  const card: Card = { id: CardId.make("c"), fiction: [], greetings: [], lore: [], guard: [], state: spec }
  const { state: _, ...bare } = card
  assert.ok(!("state" in manuscriptOf(bare)) && !("state" in cardOf(bare, manuscriptOf(bare))))
  assert.equal(cardOf(card, manuscriptOf(card)).state, spec)
})

// ── Whatever a schema looks like ──
const of = <const A extends readonly (string | number | boolean)[]>(...values: A) =>
  Arbitrary.schema(Schema.Literals(values))
/** An author's word as a card may hold it: none, blank, padded or plain. */
const said = of("none", "", "  ", " 潮位 ", "Tide", "How far?\nKeep it otherwise.")
const typed = of("", "   ", "潮位", " 晚潮 ", "Judge it by the last line.\n\nKeep it otherwise.")
const node = (depth: number): Arbitrary.Arbitrary<Json> =>
  Arbitrary.all({
    shape: of("enum", "boolean", "integer", "string", "nullable", "ref", ...(depth ? DEEP : [])),
    label: said,
    prompt: said,
    marks: Arbitrary.all({ logic: of(false, false, false, true), hidden: of(false, true), first: of(false, true) }),
    kids: depth
      ? Arbitrary.array(node(depth - 1), { minLength: 1, maxLength: 3 })
      : Arbitrary.Constant([{ type: "string" }]),
  }).pipe(
    Arbitrary.map(({ shape, label, prompt, marks, kids }): Json => {
      if (shape === "ref") return { $ref: `#/$defs/${prompt === "Tide" ? "crew" : "mood"}` }
      const words = {
        ...(label !== "none" && { "x-label": label }),
        ...(prompt !== "none" && { "x-prompt": prompt }),
        ...(marks.logic && { "x-authority": "logic" }),
        ...(marks.hidden && { "x-hidden": true }),
      }
      const fields = Object.fromEntries(kids.map((kid, i) => [`f${i}`, kid]))
      const body: Json = {
        enum: { enum: ["岸边", "江心"] },
        boolean: { type: "boolean", default: false },
        integer: { type: "integer", minimum: 0, maximum: 3, "x-bands": [{ id: "low", min: 0, label: "低" }] },
        string: { type: "string", title: "A title" },
        nullable: { type: ["string", "null"] },
        object: { type: "object", properties: fields, required: ["f0"] },
        array: { type: "array", items: kids[0], maxItems: 4 },
        map: { type: "object", additionalProperties: kids[0] },
        union: { anyOf: [{ type: "object", properties: fields, ...words }, { type: "null" }] },
      }[shape]
      return shape === "union" ? body : marks.first ? { ...words, ...body } : { ...body, ...words }
    }),
  )
const DEEP = ["object", "array", "map", "union"] as const
const cardWith = Arbitrary.all({
  fields: Arbitrary.array(node(2), { minLength: 1, maxLength: 4 }),
  mood: node(0).pipe(Arbitrary.map((n) => ("$ref" in n ? { type: "string", "x-prompt": "How it reads." } : n))),
  crew: node(1),
}).pipe(
  Arbitrary.map(({ fields, mood, crew }): Card & { readonly state: StateSpec } => ({
    id: CardId.make("any"),
    fiction: [{ id: "tense", text: "雾。", when: { path: "p0", is: 1 } }],
    greetings: [{ text: "开场。" }],
    lore: [],
    guard: [],
    state: {
      schema: {
        type: "object",
        "x-note": [{ of: "the author" }],
        // a member of `crew` is another: a definition may hold itself
        $defs: { mood, crew: { type: "object", properties: { self: crew, next: { $ref: "#/$defs/crew" } } } },
        properties: Object.fromEntries(fields.map((field, i) => [`p${i}`, field])),
      },
      initial: { p0: 1 },
    },
  })),
)
/** A schema with every word of an author's taken out of it. */
const mute = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(mute)
    : typeof v === "object" && v !== null
      ? Object.fromEntries(
          Object.entries(v).flatMap(([k, x]) => (k === "x-label" || k === "x-prompt" ? [] : [[k, mute(x)]])),
        )
      : v
const keptLabel = (now: string, f: StateField) => {
  if (now === (f.label ?? f.name)) return f.label
  const trimmed = now.trim()
  return !trimmed || trimmed === f.path ? undefined : trimmed
}
const kept = (now: string, was: string | undefined) => (now === (was ?? "") ? was : now.trim() || undefined)

it.prop("any state read and left alone is the card's own, key for key", { card: cardWith }, ({ card }) => {
  const m = manuscriptOf(card)
  const back = cardOf(card, m)
  assert.equal(JSON.stringify(back), JSON.stringify(card))
  assert.equal(back.state, card.state)
  for (const f of stateFields(card.state)) assert.equal(wordedState(card.state, f, asRead(f)), card.state, f.path)
})

it.prop(
  "a field of any state takes the words given it, trimmed; every other field and every key that is no word stays",
  { card: cardWith, label: typed, prompt: typed },
  ({ card: { state }, label, prompt }) => {
    const before = stateFields(state)
    for (const f of before) {
      const next = wordedState(state, f, { label, prompt })
      const after = new Map(stateFields(next).map((g) => [g.id, g]))
      const now = after.get(f.id)
      assert.ok(now && after.size === before.length, f.path)
      assert.deepEqual([now.label, now.prompt], [keptLabel(label, f), kept(prompt, f.prompt)], f.path)
      assert.equal(next.initial, state.initial)
      assert.deepEqual(mute(next.schema), mute(state.schema))
      for (const g of before) {
        if (g.labelAt.join("/") !== f.labelAt.join("/")) assert.equal(after.get(g.id)?.label, g.label, g.path)
        if (g.promptAt.join("/") !== f.promptAt.join("/")) assert.equal(after.get(g.id)?.prompt, g.prompt, g.path)
      }
      // a word that was not there, taken back, leaves the state it was never written in
      const without = (from: StateSpec, field: StateField, words: { label: string; prompt: string }) =>
        wordedState(from, field, {
          label: f.label === undefined ? "" : words.label,
          prompt: f.prompt === undefined ? "" : words.prompt,
        })
      assert.equal(
        canonicalJson(without(next, now, asRead(now)).schema),
        canonicalJson(without(state, f, { label, prompt }).schema),
        f.path,
      )
    }
  },
)

it.prop(
  "the source of any entry stands on its own and keeps all its words do not say",
  { card: cardWith },
  ({ card }) => {
    const { schema, initial } = card.state
    for (const f of stateFields(card.state)) {
      const { key, schema: shown, initial: start, ...defs } = slice(f)
      assert.equal(key, f.path)
      const node = (schema.properties as Record<string, Json>)[f.path]
      assert.deepEqual(mute(shown), mute(node), f.path)
      assert.deepEqual(start, (initial as Json)[f.path], f.path)
      const refs = (v: unknown): string[] =>
        typeof v !== "object" || v === null
          ? []
          : Object.entries(v).flatMap(([k, x]) => (k === "$ref" ? [x as string] : refs(x)))
      const named = new Set(refs(slice(f)).map((ref) => ref.slice("#/$defs/".length)))
      assert.deepEqual(new Set(Object.keys(defs.$defs ?? {})), named, f.path)
      for (const [key, def] of Object.entries(defs.$defs ?? {}))
        assert.deepEqual(mute(def), mute((schema.$defs as Json)[key]))
      const holder = f.labelAt[0] === "$defs" ? (defs.$defs![f.labelAt[1]] as Json) : shown
      if (f.labelAt.length === 2) assert.ok(!("x-label" in holder) && !("x-prompt" in holder), f.path)
    }
  },
)

it.prop(
  "an author's words and the assistant's structure, written at once, both stand",
  { card: cardWith, prompt: typed },
  ({ card, prompt }) => {
    /** What the assistant writes meanwhile: a field of its own, and another gate on the prompts. */
    const structured = (from: typeof card): Card => ({
      ...from,
      fiction: from.fiction.map((f) => ({ ...f, when: { path: "added", is: true }, condition: "起雾以后" })),
      state: {
        initial: { ...(from.state.initial as object), added: false },
        schema: {
          ...from.state.schema,
          properties: {
            ...(from.state.schema.properties as object),
            added: { type: "boolean", "x-prompt": "起雾了没有；没提到就不变" },
          },
        },
      },
    })
    const m = manuscriptOf(card)
    for (const f of stateFields(card.state)) {
      const state = wordedState(card.state, f, { label: f.label ?? f.name, prompt })
      const authored = cardOf(card, { ...m, state })
      const merged = threeWayMerge(
        ...([card, authored, structured(card)] as unknown as [Schema.Json, Schema.Json, Schema.Json]),
      )
      assert.ok(merged.ok, JSON.stringify(merged))
      assert.equal(canonicalJson(merged.value), canonicalJson(structured({ ...authored, state })), f.path)
    }
  },
)
