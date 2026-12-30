import assert from "node:assert/strict"
import { Schema } from "effect"
import { test } from "vite-plus/test"
import { ProductId } from "../src/ids.ts"
import {
  compileTheaterSchema,
  DEFAULT_COMPOSER_THEATER_SCHEMA,
  validateTheater,
  type Catalog,
  type Theater,
} from "../src/theater.ts"

const codec = (theater: Theater, catalogs: readonly Catalog[] = []) =>
  compileTheaterSchema(theater, catalogs) as Schema.Codec<unknown>

test("composer theaters default to a bounded string list and reject other output shapes", () => {
  const theater: Theater = { id: ProductId.make("options"), surface: "composer", text: "Options" }
  assert.deepEqual(DEFAULT_COMPOSER_THEATER_SCHEMA, {
    type: "array",
    items: { type: "string" },
    maxItems: 4,
  })
  assert.deepEqual(Schema.decodeUnknownSync(codec(theater))(["说", "走"]), ["说", "走"])
  assert.throws(() => Schema.decodeUnknownSync(codec(theater))("走"))
  assert.throws(() => Schema.decodeUnknownSync(codec(theater))(["一", "二", "三", "四", "五"]))
  assert.throws(() => Schema.decodeUnknownSync(codec(theater))(["一", 2]))
})

test("composer schemas must describe string arrays and keep their JSON Schema constraints", () => {
  const theater: Theater = {
    id: ProductId.make("moves"),
    surface: "composer",
    text: "Options",
    inputPhase: "postState",
    schema: { type: "array", minItems: 2, maxItems: 3, items: { type: "string", maxLength: 5 } },
  }
  validateTheater(theater)
  const schema = codec(theater)
  assert.deepEqual(Schema.decodeUnknownSync(schema)(["留", "走"]), ["留", "走"])
  assert.throws(() => Schema.decodeUnknownSync(schema)(["留"]))
  assert.throws(() => Schema.decodeUnknownSync(schema)(["现在就离开这条船", "走"]))
  assert.throws(() => validateTheater({ ...theater, schema: { type: "string" } }), /array of strings/)
  assert.throws(() => validateTheater({ ...theater, schema: { type: "array" } }), /array of strings/)
  assert.throws(
    () => validateTheater({ ...theater, schema: { type: "array", items: { type: "object" } } }),
    /array of strings/,
  )
  assert.throws(
    () => validateTheater({ ...theater, schema: { type: "array", items: [{ type: "string" }] } }),
    /array of strings/,
  )
})

test("composer item schemas may constrain strings through a catalog", () => {
  const catalog: Catalog = { id: "moves", items: [{ id: "wait" }, { id: "leave" }] }
  const theater: Theater = {
    id: ProductId.make("moves"),
    surface: "composer",
    text: "Options",
    inputPhase: "postState",
    schema: { type: "array", items: { type: "string", "x-catalog": "moves" }, maxItems: 2 },
  }
  validateTheater(theater, [catalog])
  const schema = codec(theater, [catalog])
  assert.deepEqual(Schema.decodeUnknownSync(schema)(["wait", "leave"]), ["wait", "leave"])
  assert.throws(() => Schema.decodeUnknownSync(schema)(["unknown"]))
})
