import { Schema } from "effect"
import type { Layer } from "./layer.ts"

export const packSections = ["entries", "products", "lexicon", "snippets", "format"] as const
export type PackSection = (typeof packSections)[number]
export type PackSelection = Partial<Record<PackSection, readonly string[]>>
export type PackItems = Pick<Layer, PackSection>
export type RenamedItem = { section: PackSection; before: string; after: string }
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
  section: Schema.optional(Schema.Literals(packSections)),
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
  if (!Object.keys(selected).length)
    throw new PackTransferError({ reason: "empty-selection", message: "Select at least one item" })
  return selected
}
