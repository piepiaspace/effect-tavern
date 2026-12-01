import { test } from "vite-plus/test"
import {
  CardId,
  ModelId,
  NodeId,
  PersonaId,
  ProductId,
  ResourceId,
  StoryId,
  entryResourceId,
  memoryResourceId,
  parseResourceId,
} from "../src/ids.ts"
// The storage identity of an asset follows its JSON projection on every host.
import assert from "node:assert/strict"
import { canonicalJson, hashUtf8, deriveStanding } from "../src/storage.ts"
import type { Persona } from "../src/library.ts"
const persona: Persona = { id: PersonaId.make("p"), name: "P", text: "😀" }
test("Index 2 is a hole, while index 1 is explicitly undefined", () => {
  assert.equal(canonicalJson(persona), '{"id":"p","name":"P","text":"😀"}')
  const values: unknown[] = [{ 2: true, 10: false }, undefined]
  // Index 2 is a hole, while index 1 is explicitly undefined.
  values[3] = null
  const asset = { b: values, a: 1, missing: undefined }
  assert.equal(canonicalJson(asset), '{"a":1,"b":[{"10":false,"2":true},null,null,null]}')
  assert.equal(canonicalJson(asset), canonicalJson(JSON.parse(JSON.stringify(asset))))
  assert.throws(() => canonicalJson(undefined), TypeError)
  assert.throws(() => hashUtf8("\ud800"), /surrogate/)
  assert.doesNotThrow(() => hashUtf8(canonicalJson("\ud800")))
  const anchor = { hash: hashUtf8("{}"), updatedAt: null }
  assert.deepEqual(deriveStanding(hashUtf8("{}"), anchor), { status: "clean", ...anchor })
  const workingHash = hashUtf8(canonicalJson(asset))
  assert.deepEqual(deriveStanding(workingHash, anchor), {
    status: "drifted",
    workingHash,
    anchorHash: anchor.hash,
    updatedAt: null,
  })
  for (const value of [0, -1, 1.5, Infinity]) assert.throws(() => StoryId.make(value))
  assert.equal(NodeId.make(0), 0)
  assert.throws(() => NodeId.make(-1))
  for (const value of ["", " card", "card "]) assert.throws(() => CardId.make(value))
  assert.equal(ModelId.make("上游/a:b #2"), "上游/a:b #2")
  assert.deepEqual(parseResourceId(entryResourceId("pack", "包/entry", "details")), {
    source: "pack",
    entry: "包/entry",
    pack: "包",
    item: "entry",
    section: "details",
  })
  assert.deepEqual(parseResourceId(entryResourceId("pack", "old#pack/item", "sec/one")), {
    source: "pack",
    entry: "old#pack/item",
    section: "sec/one",
    pack: "old#pack",
    item: "item",
  })
  const memory = memoryResourceId(ProductId.make("人物/甲#一"), "甲/#乙")
  assert.deepEqual(parseResourceId(memory), {
    source: "memory",
    product: "人物/甲#一",
    encodedKey: encodeURIComponent("甲/#乙"),
  })
  assert.throws(() => ResourceId.make("memory:missing-key-separator"))
})
