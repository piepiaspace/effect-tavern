import { Schema } from "effect"
import type { Unit, contextLookup } from "../context.ts"
import { ResourceId } from "../ids.ts"

const Evidence = Schema.Struct({
  sourceId: ResourceId,
  quote: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
})

/** Ranked, optional hints. Both IDs address the same authorized resources as deliver. */
export const LookupLeads = Schema.Array(
  Schema.Struct({ resourceId: ResourceId, evidence: Schema.optionalKey(Evidence) }),
).check(Schema.isMaxLength(200))
export type LookupLeads = typeof LookupLeads.Type

export const checkLeads = (lookup: ReturnType<typeof contextLookup>, leads: LookupLeads) => {
  // units() gives us fresh catalog labels. Keep each section with its parent and any outstanding judge.
  const owners = new Map<string, Unit>()
  for (const unit of lookup.units()) {
    if (!unit.resident) owners.set(unit.resourceId, unit)
    for (const section of unit.sections ?? []) owners.set(section.resourceId, unit)
  }
  const priority = new Map<string, number>()
  const entries = new Map<string, Unit>()
  const evidence = new Map<string, typeof Evidence.Type>()
  for (const { resourceId, evidence: passage } of leads) {
    const unit = owners.get(resourceId)
    if (!unit) continue
    if (!priority.has(resourceId)) priority.set(resourceId, priority.size)
    entries.set(unit.resourceId, unit)
    if (!passage || evidence.has(resourceId)) continue
    const { sourceId, quote } = passage
    const source = owners.get(sourceId)
    if (!source || source.judge || sourceId === resourceId || !quote.trim()) continue
    // Peek at precisely the specified body. A delivery plan might put its parent first.
    const read = lookup.peek([sourceId])
    if (!read.ok || !read.value[sourceId].includes(quote)) continue
    evidence.set(resourceId, passage)
    const label = unit.sections?.find((s) => s.resourceId === resourceId) ?? unit
    label.evidence = passage
  }
  const rank = (id: string) => priority.get(id) ?? priority.size
  for (const unit of entries.values()) {
    if (unit.sections) unit.sections = [...unit.sections].sort((a, b) => rank(a.resourceId) - rank(b.resourceId))
  }
  return { suggested: { entries, priority }, evidence }
}
