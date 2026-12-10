import { Schema, SchemaIssue } from "effect"
import { decodeLayer, entryProblem, Layer, PackPaletteError } from "@effect-tavern/runtime/src/layer.ts"
import { AssetValidationError } from "@effect-tavern/runtime/src/lore.ts"
import {
  packSections,
  PackTransferError,
  selectPackItems,
  type PackItems,
  type RenamedItem,
} from "@effect-tavern/runtime/src/pack-assets.ts"
import { isValidPattern } from "@effect-tavern/runtime/src/polish.ts"
import type { Data } from "./data.ts"
import { MissingPack } from "./sqlite-pack-edits.ts"

const ids = Schema.optionalKey(Schema.Array(Schema.String))
const selection = Schema.Struct({ entries: ids, theaters: ids, lexicon: ids, snippets: ids, format: ids, judges: ids })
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
  try {
    return applyTransfer(data, raw)
  } catch (error) {
    if (error instanceof MissingPack) throw new PackTransferError({ reason: "missing-pack", message: error.message })
    if (error instanceof AssetValidationError)
      throw new PackTransferError({
        reason: error.reason,
        message: error.message,
        section: error.field === "polish.judges" ? "judges" : packSections.find((s) => s === error.field),
        index: error.index,
      })
    if (Schema.isSchemaError(error)) throw new PackTransferError({ reason: "invalid-request", message: error.message })
    throw error
  }
}

/** Report the first incoming entry that would exceed a group's limit. Destination entries precede the selection. */
function checkedPack(value: Layer, before = 0): Layer {
  try {
    return decodeLayer(value)
  } catch (error) {
    if (error instanceof PackPaletteError)
      throw new PackTransferError({
        reason: error.code === "pack-palette-full" ? "palette-full" : "invalid-item",
        message: error.message,
        section: "entries",
        index: error.index - before,
      })
    throw error
  }
}

function importPack(body: unknown): Layer {
  try {
    return checkedPack(Schema.decodeUnknownSync(Layer)(body, { onExcessProperty: "error" }))
  } catch (error) {
    if (!Schema.isSchemaError(error)) throw error
    const path = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0]?.path
    const isJudge = path?.[0] === "polish" && path?.[1] === "judges"
    const section = isJudge ? ("judges" as const) : packSections.find((s) => s === path?.[0])
    const index = isJudge ? path?.[2] : path?.[1]
    throw new PackTransferError({
      reason: section ? "invalid-item" : "invalid-file",
      message: error.message,
      section,
      index: typeof index === "number" ? index : undefined,
    })
  }
}

function applyTransfer(data: Data, raw: unknown) {
  const op = Schema.decodeUnknownSync(Transfer)(raw, { onExcessProperty: "error" })
  if (op.action !== "import" && op.source === op.target)
    throw new PackTransferError({ reason: "same-pack", message: "Choose a different destination pack" })
  if (op.action === "import" && op.target === null && !op.name.trim())
    throw new PackTransferError({ reason: "invalid-request", message: "A new pack needs a name" })
  const touched = op.action === "import" ? (op.target === null ? [] : [op.target]) : [op.target, op.source]
  return data.packs.edit(touched, op.target === null, ([target, origin], nameFor) => {
    let incoming: PackItems
    let source: Layer | undefined
    let names: Layer["names"]
    let incomingPolish: Layer["polish"]
    let destination: Layer
    if (op.action === "import") {
      if (!op.file || typeof op.file !== "object" || Array.isArray(op.file))
        throw new PackTransferError({ reason: "invalid-file", message: "Expected a pack object" })
      const body = { ...op.file, id: crypto.randomUUID(), name: op.name }
      const imported = importPack(body)
      for (const [index, entry] of (imported.entries ?? []).entries()) {
        const problem = entryProblem(entry)
        if (problem)
          throw new PackTransferError({
            reason: "invalid-item",
            message: `entries[${index}]: ${problem}`,
            section: "entries",
            index,
          })
      }
      for (const [index, item] of (imported.lexicon ?? []).entries()) {
        if (!isValidPattern(item.pattern))
          throw new PackTransferError({
            reason: "invalid-item",
            message: `lexicon[${index}]: invalid regular expression`,
            section: "lexicon",
            index,
          })
      }
      incoming = imported
      names = imported.names
      incomingPolish = imported.polish
      destination = op.target === null ? { id: imported.id, name: nameFor(op.name.trim()) } : target
    } else {
      source = origin
      destination = target
      incoming = selectPackItems(source, op.selection)
      incomingPolish = incoming.polish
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
      const activeTags =
        section === "entries"
          ? new Set(
              (destination.entries ?? [])
                .filter((entry) => entry.tag !== undefined && entry.enabled !== false)
                .map((entry) => entry.tag!),
            )
          : undefined
      const append = items.map((item) => {
        let next = item
        if (used.has(next.id)) {
          let id: string
          do {
            id = crypto.randomUUID()
          } while (used.has(id) || ids.has(id))
          used.add(id)
          renamed.push({ section, before: item.id, after: id })
          next = { ...next, id }
        }
        if (section === "entries" && activeTags && "tag" in next && next.tag !== undefined && next.enabled !== false) {
          const entryTag = next.tag as Parameters<typeof activeTags.has>[0]
          if (activeTags.has(entryTag)) next = { ...next, enabled: false }
          else activeTags.add(entryTag)
        }
        return next
      })
      Object.assign(added, { [section]: [...current, ...append] })
      if (op.action === "move")
        Object.assign(remaining, { [section]: source![section]!.filter((item) => !ids.has(item.id)) })
    }
    if (names) Object.assign(added, { names: { ...names, ...destination.names } })
    if (incomingPolish) {
      if (op.action === "import" && op.target === null) {
        Object.assign(added, { polish: incomingPolish })
      } else {
        const curJudges = destination.polish?.judges ?? []
        const used = new Set(curJudges.map((j) => j.id))
        const incomingJudges = incomingPolish.judges ?? []
        const incomingIds = new Set(incomingJudges.map((j) => j.id))
        const mergedJudges = [
          ...curJudges,
          ...incomingJudges.map((j) => {
            if (!used.has(j.id)) {
              used.add(j.id)
              return j
            }
            let id: string
            do {
              id = crypto.randomUUID()
            } while (used.has(id) || incomingIds.has(id))
            used.add(id)
            renamed.push({ section: "judges", before: j.id, after: id })
            return { ...j, id }
          }),
        ]
        const echo = destination.polish?.echo ?? incomingPolish.echo
        Object.assign(added, {
          polish: {
            ...(echo !== undefined && { echo }),
            ...(mergedJudges.length > 0 && { judges: mergedJudges }),
          },
        })
        if (op.action === "move" && incomingJudges.length && source?.polish?.judges) {
          const leftJudges = source.polish.judges.filter((j) => !incomingIds.has(j.id))
          if (leftJudges.length || source.polish.echo !== undefined) {
            Object.assign(remaining, {
              polish: {
                ...(source.polish.echo !== undefined && { echo: source.polish.echo }),
                ...(leftJudges.length > 0 && { judges: leftJudges }),
              },
            })
          } else {
            delete remaining.polish
          }
        }
      }
    }
    const write = [checkedPack(added, destination.entries?.length)]
    if (op.action === "move") write.push(decodeLayer(remaining))
    return { write, result: { id: destination.id, renamed } }
  })
}
