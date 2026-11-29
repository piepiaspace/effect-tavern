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

export class PackTransferError extends Error {
  readonly code = "pack-transfer"
  constructor(
    readonly reason: TransferReason,
    detail: string,
    readonly section?: PackSection,
    readonly index?: number,
  ) {
    super(detail)
  }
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
      throw new PackTransferError("missing-item", `Missing selected item in ${section}`, section, index)
    }
    Object.assign(selected, { [section]: items })
  }
  if (!Object.keys(selected).length) throw new PackTransferError("empty-selection", "Select at least one item")
  return selected
}
