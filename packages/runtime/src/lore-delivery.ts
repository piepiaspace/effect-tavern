import { freeze, loreResource, type DeliverySnapshot } from "./context.ts"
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
