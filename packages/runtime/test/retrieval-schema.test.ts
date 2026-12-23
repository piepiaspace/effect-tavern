import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Schema } from "effect"
import { Card, LoreEntry } from "../src/card.ts"
import { declare, jsonSchemas } from "../src/catalog/declarations.ts"
import { EntrySection } from "../src/lore.ts"
import { Layer, PackEntry } from "../src/layer.ts"
import { PolishJudge } from "../src/polish.ts"
import { Divert, StorybookSpec } from "../src/storybook.ts"
import { Theater } from "../src/theater.ts"

const contracts = {
  title: "Display name of the entry, included as subject context during lookup.",
  summary: "Catalog description of the entry identity, content, or scope, used for retrieval without reading its body.",
  judge:
    "Custom yes/no question replacing default relevance for on-demand retrieval. Title and summary remain available as context. Use unlock for deterministic access control.",
  sectionId: "Unique section ID within this entry, addressed as <entryId>#<sectionId>.",
  sectionTitle: "Heading shown for this on-demand section.",
  theater:
    'Optional yes/no question evaluated over <scene> and <input> for automatic theaters (trigger: "turn"). Skips generation only on a clear no (p < LO).',
  polish:
    "Yes/no criterion evaluated outside character dialogue over the selected tail or paragraph. Spans above HI become rewrite targets.",
  cue: "Post-turn yes/no condition evaluated over the settled <scene> and <input>. Fires the divert only on a clear yes (p > HI).",
} as const
const nouns = ["Card", "LoreEntry", "Pack", "Theater", "Storybook"]
const operations = [
  {
    input: Schema.Struct({
      card: Card,
      lore: LoreEntry,
      pack: Layer,
      entry: PackEntry,
      section: EntrySection,
      theater: Theater,
      polish: PolishJudge,
      divert: Divert,
      storybook: StorybookSpec,
    }),
    output: Schema.Void,
  },
]
const typeBody = (types: string, name: string) => {
  const body = types.split(`type ${name} = `)[1]
  assert.ok(body, `Missing ${name} declaration`)
  return body.split(/^type /m)[0]
}
const json = jsonSchemas(operations, nouns)
const object = (value: unknown): Record<string, unknown> => {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}
const resolve = (value: unknown): Record<string, unknown> => {
  let node = object(value)
  while (typeof node.$ref === "string") {
    assert.ok(node.$ref.startsWith("#/$defs/"))
    node = object(json.$defs[node.$ref.slice(8)])
  }
  return node
}
const property = (value: unknown, key: string) => resolve(object(resolve(value).properties)[key])
const items = (value: unknown) => resolve(resolve(value).items)
const description = (value: unknown, key: string, expected: string) => {
  assert.equal(property(value, key).description, expected)
}

test("catalog TypeScript declarations describe lore and pack retrieval fields through shared entryFields", () => {
  const declared = declare(operations, nouns)
  for (const name of ["LoreEntry", "Pack"]) {
    const body = typeBody(declared.types, name)
    assert.ok(body.includes(`title?: string; // ${contracts.title}`))
    assert.ok(body.includes(`summary?: string; // ${contracts.summary}`))
    assert.ok(body.includes(`judge?: string; // ${contracts.judge}`))
    assert.ok(body.includes(`id: string; // ${contracts.sectionId}`))
    assert.ok(body.includes(`title?: string; // ${contracts.sectionTitle}`))
  }
  assert.match(typeBody(declared.types, "Card"), /lore: LoreEntry\[\]/)
  assert.ok(declared.signatures[0].input.includes(contracts.judge))
})

test("catalog JSON Schemas preserve shared entry descriptions and optional field shape", () => {
  const input = json.schemas[0].input
  const lore = property(input, "lore")
  const packEntry = property(input, "entry")
  const nestedLore = items(property(property(input, "card"), "lore"))
  const nestedPackEntry = items(property(property(input, "pack"), "entries"))
  for (const entry of [lore, packEntry, nestedLore, nestedPackEntry]) {
    description(entry, "title", contracts.title)
    description(entry, "summary", contracts.summary)
    description(entry, "judge", contracts.judge)
    const required = resolve(entry).required
    assert.ok(Array.isArray(required))
    assert.ok(!required.includes("title") && !required.includes("summary") && !required.includes("judge"))
    const section = items(property(entry, "sections"))
    description(section, "id", contracts.sectionId)
    description(section, "title", contracts.sectionTitle)
  }
  const section = property(input, "section")
  description(section, "id", contracts.sectionId)
  description(section, "title", contracts.sectionTitle)
})

test("theater, polish and storybook declarations keep their distinct yes/no contracts", () => {
  const declared = declare(operations, nouns)
  assert.ok(typeBody(declared.types, "Theater").includes(`judge?: string; // ${contracts.theater}`))
  assert.ok(typeBody(declared.types, "Pack").includes(`judge: string; // ${contracts.polish}`))
  assert.ok(typeBody(declared.types, "Storybook").includes(`cue?: string; // ${contracts.cue}`))
  const input = json.schemas[0].input
  description(property(input, "theater"), "judge", contracts.theater)
  description(property(input, "polish"), "judge", contracts.polish)
  description(property(input, "divert"), "cue", contracts.cue)
  const pack = property(input, "pack")
  description(items(property(property(pack, "polish"), "judges")), "judge", contracts.polish)
  const storybook = property(input, "storybook")
  description(items(property(items(property(storybook, "knots")), "diverts")), "cue", contracts.cue)
})

test("annotations after the last check survive declare and JSON Schema before optionalKey", () => {
  const text = "Contract attached after all checks."
  const checked = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1)).annotate({ description: text })
  const input = Schema.Struct({ checked: Schema.optionalKey(checked) })
  const ops = [{ input, output: Schema.Void }]
  assert.match(declare(ops).signatures[0].input, /checked\?: string; \/\/ Contract attached after all checks\./)
  const schema = object(jsonSchemas(ops).schemas[0].input)
  const field = object(object(schema.properties).checked)
  assert.equal(field.description, text)
  assert.equal(field.minLength, 1)
  assert.ok(!Array.isArray(schema.required) || !schema.required.includes("checked"))
  assert.equal(Schema.is(input)({ checked: " allowed " }), false)
  assert.equal(Schema.is(input)({ checked: "" }), false)
  assert.equal(Schema.is(input)({ checked: "allowed" }), true)
})
