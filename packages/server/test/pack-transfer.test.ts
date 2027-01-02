import { test } from "vite-plus/test"
import { PackId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { transferPack } from "../src/pack-transfer.ts"
import { packSections, selectPackItems } from "@effect-tavern/runtime/src/pack-assets.ts"
import { handle } from "../src/serve.ts"
import { library } from "../src/library.ts"

test("a pack exports and imports with its assets", async () => {
  const data = open(":memory:")

  try {
    const source = {
      id: PackId.make("a"),
      name: "A",
      names: { city: "港口" },
      entries: [
        { id: "one", text: "{{city}}" },
        { id: "two", text: "Second.", tag: "echo" },
      ],
      snippets: [{ id: "s", name: "Say", text: "Say" }],
      format: [{ id: "f", label: "()", text: "(", after: ")" }],
      lexicon: [{ id: "x", pattern: "echo" }],
      theaters: [{ id: ProductId.make("p"), text: "Next" }],
    } as const
    data.packs.put(source)
    const imported = transferPack(data, { action: "import", target: null, name: "A", file: source })
    const copy = data.packs.get(imported.id)!
    assert.notEqual(imported.id, source.id)
    assert.notEqual(copy.name, source.name)
    assert.deepEqual(copy.names, source.names)
    for (const section of packSections) assert.deepEqual(copy[section], source[section])
    const selection = { entries: ["two", "one"], theaters: ["p"], format: ["f"], lexicon: ["x"], snippets: ["s"] }
    const partial = selectPackItems(source, selection)
    assert.equal(partial.entries![0].id, "one")
    assert.ok(!("names" in partial))
    const moved = transferPack(data, { action: "move", source: "a", target: imported.id, selection })
    assert.equal(moved.renamed.length, 6)
    for (const section of packSections) {
      assert.equal(data.packs.get("a")![section]?.length, 0)
      assert.equal(data.packs.get(imported.id)![section]?.length, source[section].length * 2)
    }
    const echoEntries = data.packs.get(imported.id)?.entries?.filter((entry) => entry.tag === "echo") ?? []
    assert.equal(echoEntries.length, 2)
    assert.deepEqual(
      echoEntries.map((entry) => entry.enabled !== false),
      [true, false],
    )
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
    const wire = handle(
      library({
        data,
        model: () => {
          throw new Error("Unexpected model request")
        },
      }),
    )
    const check = async (body: unknown, reason: string, section?: string, index?: number) => {
      const response = await wire(
        new Request("http://localhost/pack-transfers", { method: "POST", body: JSON.stringify(body) }),
      )
      assert.equal(response.status, reason === "missing-pack" ? 404 : 400)
      const error = await response.json()
      assert.ok(error.message.length > 0)
      assert.deepEqual(
        [error.code, error.reason, error.section, error.index],
        ["pack-transfer", reason, section, index],
      )
    }
    const importing = (file: unknown) => ({ action: "import", target: "a", name: "A", file })
    await check(importing(null), "invalid-file")
    await check(importing({ unexpected: [] }), "invalid-file")
    await check(importing({ format: [source.format[0], { id: "broken" }] }), "invalid-item", "format", 1)
    await check(importing({ theaters: [{ ...source.theaters[0], surface: "bad" }] }), "invalid-item", "theaters", 0)
    await check(importing({ entries: [{ id: "empty", text: "" }] }), "invalid-item", "entries", 0)
    await check(importing({ lexicon: [...source.lexicon, ...source.lexicon] }), "duplicate-id", "lexicon", 1)
    await check(importing({ polish: { judges: [{ id: "j-bad", label: "x" }] } }), "invalid-item", "judges", 0)
    await check(
      importing({
        polish: {
          judges: [
            { id: "j-dup", label: "a", judge: "x" },
            { id: "j-dup", label: "b", judge: "y" },
          ],
        },
      }),
      "duplicate-id",
      "judges",
      1,
    )
    // Full pack import to a new pack preserves polish config (echo + judges)
    const withPolish = transferPack(data, {
      action: "import",
      target: null,
      name: "With Polish",
      file: {
        lexicon: source.lexicon,
        polish: { echo: true, judges: [{ id: "j-1", label: "钩子", judge: "是否有反问？", scope: "tail" }] },
      },
    })
    const savedPolish = data.packs.list().find((p) => p.id === withPolish.id)
    assert.deepEqual(savedPolish?.polish, {
      echo: true,
      judges: [{ id: "j-1", label: "钩子", judge: "是否有反问？", scope: "tail" }],
    })
    data.packs.del(withPolish.id)
    const moving = { action: "move", source: imported.id, target: "a", selection: { entries: ["one", "missing"] } }
    await check(moving, "missing-item", "entries", 1)
    await check({ ...moving, selection: {} }, "empty-selection")
    await check({ ...moving, target: imported.id }, "same-pack")
    await check({ ...moving, target: "missing" }, "missing-pack")
    await check({ ...moving, action: "unknown" }, "invalid-request")
    assert.deepEqual(data.packs.list(), saved)

    const echo = { id: "extra", text: "Echo.", tag: "echo" } as const
    const full = {
      id: PackId.make("full"),
      name: "Full",
      entries: [
        { ...echo, id: "first", enabled: false },
        { ...echo, id: "second" },
      ],
    }
    const pickup = { id: PackId.make("pickup"), name: "Pickup", entries: [{ id: "plain", text: "Ordinary" }, echo] }
    data.packs.put(full)
    data.packs.put(pickup)
    const both = data.packs.list()
    for (const action of ["copy", "move"])
      await check(
        { action, source: pickup.id, target: full.id, selection: { entries: ["plain", echo.id] } },
        "palette-full",
        "entries",
        1,
      )
    await check({ ...importing(pickup), target: full.id }, "palette-full", "entries", 1)
    await check({ ...importing({ entries: [...full.entries, echo] }), target: null }, "palette-full", "entries", 2)
    assert.deepEqual(data.packs.list(), both)
    transferPack(data, { action: "move", source: pickup.id, target: full.id, selection: { entries: ["plain"] } })
    assert.deepEqual(data.packs.get(pickup.id)?.entries, [echo])

    // Per-item copy and move of polish.judges (#322)
    const j1 = { id: "j-1", label: "钩子", judge: "是否有反问？", scope: "tail" as const }
    const j2 = { id: "j-2", label: "越权心理", judge: "是否替玩家下结论？", scope: "paragraph" as const }
    data.packs.put({ id: PackId.make("p-src"), name: "P Src", polish: { echo: true, judges: [j1, j2] } })
    data.packs.put({ id: PackId.make("p-dst"), name: "P Dst", polish: { judges: [j1] } })
    const copiedJudge = transferPack(data, {
      action: "copy",
      source: "p-src",
      target: "p-dst",
      selection: { judges: ["j-1"] },
    })
    assert.equal(copiedJudge.renamed.length, 1)
    assert.equal(copiedJudge.renamed[0].section, "judges")
    assert.equal(data.packs.get(PackId.make("p-dst"))?.polish?.judges?.length, 2)
    transferPack(data, {
      action: "move",
      source: "p-src",
      target: "p-dst",
      selection: { judges: ["j-2"] },
    })
    assert.deepEqual(data.packs.get(PackId.make("p-src"))?.polish, { echo: true, judges: [j1] })
    assert.equal(data.packs.get(PackId.make("p-dst"))?.polish?.judges?.length, 3)

    // Unsafe ReDoS lexicon patterns are rejected at POST /pack-transfers, PUT /packs/:id, and POST /cards
    const redosImport = await wire(
      new Request("http://localhost/pack-transfers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "import",
          target: null,
          name: "redos-pack",
          file: { lexicon: [{ id: "redos-rule", pattern: "(a+)+$", enabled: true }] },
        }),
      }),
    )
    assert.equal(redosImport.status, 400)
    const redosImportErr = await redosImport.json()
    assert.deepEqual(
      [redosImportErr.code, redosImportErr.reason, redosImportErr.section, redosImportErr.index],
      ["pack-transfer", "invalid-item", "lexicon", 0],
    )
    assert.match(redosImportErr.message, /unsafe regular expression/i)

    const redosPut = await wire(
      new Request("http://localhost/packs/a", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "A",
          lexicon: [{ id: "redos-rule", pattern: "(a+)+$", enabled: true }],
        }),
      }),
    )
    assert.equal(redosPut.status, 400)
    const redosPutErr = await redosPut.json()
    assert.match(redosPutErr.message, /unsafe regular expression/i)

    const redosCardYaml = [
      "id: redos-card",
      "title: ReDoS Card",
      "fiction: []",
      "greetings: []",
      "lore: []",
      "guard: []",
      "lexicon:",
      "  - id: redos-rule",
      '    pattern: "(a+)+$"',
    ].join("\n")
    const redosCard = await wire(
      new Request("http://localhost/cards", {
        method: "POST",
        headers: { "content-type": "application/yaml" },
        body: redosCardYaml,
      }),
    )
    assert.equal(redosCard.status, 400)
    const redosCardErr = await redosCard.json()
    assert.equal(redosCardErr.code, "card-invalid")
    assert.match(redosCardErr.message, /unsafe regular expression/i)
  } finally {
    data.close()
  }
})
