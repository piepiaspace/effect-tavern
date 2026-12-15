import { Schema } from "effect"
import type { Layer } from "./layer.ts"

export const packSections = ["entries", "theaters", "lexicon", "snippets", "format"] as const
export type PackSection = (typeof packSections)[number]
export const packTransferSections = [...packSections, "judges"] as const
export type PackTransferSection = (typeof packTransferSections)[number]
export type PackSelection = Partial<Record<PackTransferSection, readonly string[]>>
export type PackItems = Pick<Layer, PackSection | "polish">
export type RenamedItem = { section: PackTransferSection; before: string; after: string }
export const transferReasons = [
  "invalid-request",
  "invalid-file",
  "palette-full",
  "invalid-item",
  "duplicate-id",
  "missing-pack",
  "same-pack",
  "empty-selection",
  "missing-item",
] as const
export type TransferReason = (typeof transferReasons)[number]

export class PackTransferError extends Schema.TaggedError<PackTransferError>()("tavern/PackTransferError", {
  reason: Schema.Literals(transferReasons),
  message: Schema.String,
  section: Schema.optional(Schema.Literals(packTransferSections)),
  index: Schema.optional(Schema.Number),
}) {
  readonly code = "pack-transfer" as const
}

/** Keep the authored order for partial exports and transfers. An outdated selection must never move a partial batch. */
export function selectPackItems(pack: Layer, selection: PackSelection): PackItems {
  const selected: PackItems = {}
  for (const section of packSections) {
    const ids = new Set(selection[section])
    if (!ids.size) continue
    const items = (pack[section] ?? []).filter((item) => ids.has(item.id))
    if (items.length !== ids.size) {
      const present = new Set(items.map((item) => item.id))
      const index = selection[section]!.findIndex((id) => !present.has(id))
      throw new PackTransferError({
        reason: "missing-item",
        message: `Missing selected item in ${section}`,
        section,
        index,
      })
    }
    Object.assign(selected, { [section]: items })
  }
  const judgeIds = new Set(selection.judges)
  if (judgeIds.size) {
    const judges = (pack.polish?.judges ?? []).filter((item) => judgeIds.has(item.id))
    if (judges.length !== judgeIds.size) {
      const present = new Set(judges.map((item) => item.id))
      const index = selection.judges!.findIndex((id) => !present.has(id))
      throw new PackTransferError({
        reason: "missing-item",
        message: "Missing selected item in judges",
        section: "judges",
        index,
      })
    }
    Object.assign(selected, { polish: { judges } })
  }
  if (!Object.keys(selected).length)
    throw new PackTransferError({ reason: "empty-selection", message: "Select at least one item" })
  return selected
}

const ids = Schema.optionalKey(Schema.Array(Schema.String))
const selection = Schema.Struct({ entries: ids, theaters: ids, lexicon: ids, snippets: ids, format: ids, judges: ids })
/** The body of `POST /pack-transfers`: items copied or moved between packs, or a pack file imported. The server
 *  decodes it itself, so a refusal is a `PackTransferError` with its reason. */
export const PackTransfer = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["copy", "move"]), source: Schema.String, target: Schema.String, selection }),
  Schema.Struct({
    action: Schema.Literal("import"),
    file: Schema.Unknown,
    target: Schema.NullOr(Schema.String),
    name: Schema.String,
  }),
])
