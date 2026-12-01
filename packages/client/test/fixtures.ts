import { NodeId, ResourceId } from "@effect-tavern/runtime/src/ids.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
export const timelineNode = (id: number, parent: number | null, prose: string, text = `in${id}`): TimelineNode => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  prose,
  input: { text },
  invocations: [],
  theater: {},
  end: "end",
  settlementStatus: "committed",
  deliverySummary: [],
  changeSummary: { fields: 0, checks: 0, deliveries: 0, products: 0 },
})
export const token = (resourceId: string) => ({
  resourceId: ResourceId.make(resourceId),
  title: `Title ${resourceId}`,
  source: "pack" as const,
})
