import { parseResourceId } from "./ids.ts"
import { freeze, layerSeparator, resourcesAt, loreResource, type DeliverySnapshot } from "./context.ts"
import type { Disclosure } from "./lore.ts"

/** Preserve every delivered version in the journal, while request assembly selects the latest. */
const uniqueDeliveries = (snapshots: readonly DeliverySnapshot[]) => [
  ...new Map(snapshots.map((s) => [`${s.resourceId}#${s.revision}`, s])).values(),
]

/** An open offer delivers the whole newly visible face. Retrieval and player invocations are already frozen. */
export const withLoreOffers = (
  delivered: readonly DeliverySnapshot[],
  resident: readonly DeliverySnapshot[],
  entries: readonly Parameters<typeof loreResource>[0][],
  offers: readonly Disclosure[],
) => {
  if (!offers.length) return uniqueDeliveries(delivered)
  const depths = new Map(offers.map((d) => [d.id, d.layer]))
  const previous = new Map([...resident, ...delivered].map((s) => [s.resourceId, s]))
  const opened = entries.flatMap((e) => {
    const depth = depths.get(e.id)
    if (depth === undefined) return []
    const face = loreResource(e, depth)
    return [freeze(face, previous.get(face.resourceId))]
  })
  return uniqueDeliveries([...delivered, ...opened])
}

/** A standalone narrator may receive only frozen deliveries. Match their exact authored revision,
 * checking at most one candidate per entry, without interpreting the delivered prose. */
export const disclosuresOf = (
  lore: Parameters<typeof resourcesAt>[0]["lore"],
  told: readonly DeliverySnapshot[],
): Disclosure[] =>
  told.flatMap((snapshot) => {
    const { source, entry, section } = parseResourceId(snapshot.resourceId)
    if (source !== "card" || section !== undefined) return []
    const e = lore.entries.find((candidate) => candidate.id === entry)
    if (!e || e.position) return []
    let length = 0
    for (const [i, layer] of e.layers.entries()) {
      length += layer.length + (i ? layerSeparator.length : 0)
      if (length < snapshot.text.length) continue
      if (length === snapshot.text.length) {
        const resource = loreResource(e, i + 1)
        if (resource.revision === snapshot.revision) return resource.disclosures
      }
      break
    }
    return []
  })
