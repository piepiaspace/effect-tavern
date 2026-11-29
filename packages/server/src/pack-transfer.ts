import { Schema } from "effect"
import { decodeLayer, entryProblem, Layer } from "@effect-tavern/runtime/src/layer.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import {
  packSections,
  selectPackItems,
  type PackItems,
  type RenamedItem,
} from "@effect-tavern/runtime/src/pack-assets.ts"
import type { Data } from "./data.ts"

const ids = Schema.optionalKey(Schema.Array(Schema.String))
const selection = Schema.Struct({ entries: ids, products: ids, lexicon: ids, snippets: ids, format: ids })
const Transfer = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["copy", "move"]), source: Schema.String, target: Schema.String, selection }),
  Schema.Struct({
    action: Schema.Literal("import"),
    file: Schema.Unknown,
    target: Schema.NullOr(Schema.String),
    name: Schema.String,
  }),
])

export function transferPack(data: Data, raw: unknown) {
  const op = Schema.decodeUnknownSync(Transfer)(raw, { onExcessProperty: "error" })
  const read = (id: string) => {
    const pack = data.packs.get(id)
    if (!pack) throw new Error(`No such pack: ${id}`)
    return pack
  }
  return data.transaction(() => {
    let incoming: PackItems
    let source: Layer | undefined
    let names: Layer["names"]
    let destination: Layer
    if (op.action === "import") {
      if (!op.file || typeof op.file !== "object" || Array.isArray(op.file)) throw new Error("Expected a pack object")
      const body = { ...op.file, id: crypto.randomUUID(), name: op.name }
      const imported = decodeLayer(Schema.decodeUnknownSync(Layer)(body, { onExcessProperty: "error" }))
      for (const [index, entry] of (imported.entries ?? []).entries()) {
        const problem = entryProblem(entry)
        if (problem) throw new Error(`entries[${index}]: ${problem}`)
      }
      incoming = imported
      names = imported.names
      destination =
        op.target === null
          ? { id: imported.id, name: uniqueAssetName(data.packs.list(), op.name.trim() || "Pack") }
          : read(op.target)
    } else {
      if (op.source === op.target) throw new Error("Choose a different destination pack")
      source = read(op.source)
      destination = read(op.target)
      incoming = selectPackItems(source, op.selection)
    }
    const renamed: RenamedItem[] = []
    const added = { ...destination }
    const remaining = { ...source }
    for (const section of packSections) {
      const items = incoming[section]
      if (!items?.length) continue
      const current = destination[section] ?? []
      const used = new Set(current.map((item) => item.id))
      const ids = new Set(items.map((item) => item.id))
      const append = items.map((item) => {
        if (!used.has(item.id)) return item
        let id: string
        do {
          id = crypto.randomUUID()
        } while (used.has(id) || ids.has(id))
        used.add(id)
        renamed.push({ section, before: item.id, after: id })
        return { ...item, id }
      })
      Object.assign(added, { [section]: [...current, ...append] })
      if (op.action === "move")
        Object.assign(remaining, { [section]: source![section]!.filter((item) => !ids.has(item.id)) })
    }
    if (names) Object.assign(added, { names: { ...names, ...destination.names } })
    data.packs.put(decodeLayer(added))
    if (op.action === "move") data.packs.put(decodeLayer(remaining))
    return { id: destination.id, renamed }
  })
}
