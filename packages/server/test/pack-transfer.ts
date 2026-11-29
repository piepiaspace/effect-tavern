import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { transferPack } from "../src/pack-transfer.ts"
import { packSections, selectPackItems } from "@effect-tavern/runtime/src/pack-assets.ts"

const data = open(":memory:")
try {
  const source = {
    id: "a",
    name: "A",
    names: { city: "港口" },
    entries: [
      { id: "one", text: "{{city}}" },
      { id: "two", text: "Second." },
    ],
    snippets: [{ id: "s", name: "Say", text: "Say" }],
    format: [{ id: "f", label: "()", text: "(", after: ")" }],
    lexicon: [{ id: "x", pattern: "echo" }],
    products: [{ id: "p", text: "Next", role: "theater", shape: { kind: "text" } }],
  } as const
  data.packs.put(source)
  const imported = transferPack(data, { action: "import", target: null, name: "A", file: source })
  const copy = data.packs.get(imported.id)!
  assert.notEqual(imported.id, source.id)
  assert.notEqual(copy.name, source.name)
  assert.deepEqual(copy.names, source.names)
  for (const section of packSections) assert.deepEqual(copy[section], source[section])
  const selection = { entries: ["two", "one"], products: ["p"], format: ["f"], lexicon: ["x"], snippets: ["s"] }
  const partial = selectPackItems(source, selection)
  assert.equal(partial.entries![0].id, "one")
  assert.ok(!("names" in partial))
  const moved = transferPack(data, { action: "move", source: "a", target: imported.id, selection })
  assert.equal(moved.renamed.length, 6)
  for (const section of packSections) {
    assert.equal(data.packs.get("a")![section]?.length, 0)
    assert.equal(data.packs.get(imported.id)![section]?.length, source[section].length * 2)
  }
  transferPack(data, { action: "copy", source: imported.id, target: "a", selection: { lexicon: ["x"] } })
  assert.deepEqual(data.packs.get("a")!.lexicon, source.lexicon)
  const saved = data.packs.list()
  assert.throws(() =>
    transferPack(data, {
      action: "move",
      source: imported.id,
      target: "a",
      selection: { entries: ["one", "missing"] },
    }),
  )
  assert.throws(
    () =>
      transferPack(data, {
        action: "import",
        target: "a",
        name: "A",
        file: { entries: source.entries, format: [{ id: "bad" }] },
      }),
    /format/,
  )
  assert.throws(
    () =>
      transferPack(data, {
        action: "import",
        target: null,
        name: "Invalid",
        file: { entries: [...source.entries, { id: "empty", text: "", enabled: false }] },
      }),
    /entries\[2\]/,
  )
  assert.deepEqual(data.packs.list(), saved)
} finally {
  data.close()
}
console.log("pack transfer ok")
