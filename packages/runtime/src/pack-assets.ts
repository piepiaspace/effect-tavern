import type { Layer } from "./layer.ts"

export const packSections = ["entries", "products", "lexicon", "snippets", "format"] as const
export type PackSection = (typeof packSections)[number]
export type PackSelection = Partial<Record<PackSection, readonly string[]>>
export type PackItems = Pick<Layer, PackSection>
export type RenamedItem = { section: PackSection; before: string; after: string }

/** Keep the authored order for partial exports and transfers. An outdated selection must never move a partial batch. */
export function selectPackItems(pack: Layer, selection: PackSelection): PackItems {
  const selected: PackItems = {}
  for (const section of packSections) {
    const ids = new Set(selection[section])
    if (!ids.size) continue
    const items = (pack[section] ?? []).filter((item) => ids.has(item.id))
    if (items.length !== ids.size) throw new Error(`Missing selected item in ${section}`)
    Object.assign(selected, { [section]: items })
  }
  if (!Object.keys(selected).length) throw new Error("Select at least one item")
  return selected
}
