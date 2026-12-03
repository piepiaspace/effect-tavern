import { type NodeId, isResourceId, type ResourceId, type StoryId } from "./ids.ts"
// Public read contracts. The journal and complete path state never travel with a timeline.
import type { Id } from "./log.ts"
import type { Input, RecordTargets } from "./journal.ts"
import type { Phase } from "./session.ts"
import type { Beat, Check, Rules, State } from "./card.ts"
import type { DeliverySnapshot, Source } from "./context.ts"
import type { Node } from "./derived.ts"
import type { Turn } from "./journal.ts"
import type { NodeMedia } from "./media.ts"
import type { Product } from "./product.ts"
import { deepMerge, type DomainChange, type WorldState } from "./world.ts"
import type { Event } from "./session.ts"
import type { Change } from "./log.ts"

export type { NodeMedia } from "./media.ts"

export interface InvocationToken {
  resourceId: ResourceId
  title: string
  source: Source
}
export interface PlayerCatalogItem extends InvocationToken {
  category: string
  summary?: string
  available: boolean
}
export interface TimelineNode {
  latestContext?: { fields: State; world: Record<string, unknown>; derived?: Record<string, number | boolean> }
  fields?: State
  applicableViews?: readonly string[] // conditional views whose `when` held at this node
  id: NodeId
  parent: NodeId | null
  input: Turn<Beat>["input"]
  invocations: readonly InvocationToken[]
  prose: string
  theater: Record<string, unknown>
  media?: NodeMedia
  heading?: string
  end: Turn<Beat>["end"]
  sibling?: Turn<Beat>["sibling"]
  stages?: Turn<Beat>["stages"] // the stages' outcomes (stage-state.ts); what runs now is the turn in flight's (`Attach`)
  stageRevision?: number
  recordTargets?: RecordTargets
  hasOpportunities?: boolean
  canUnpolish?: boolean // polish changed the prose: the narrator's own (`TurnDetail.rawProse`) can be restored
  deliverySummary: readonly Omit<DeliverySnapshot, "text" | "residency" | "superseded">[]
  changeSummary: { fields: number; checks: number; deliveries: number; products: number }
}
export interface ProductChange {
  id: string
  change: "insert" | "patch" | "remove" | "replace"
  value: unknown
}
export interface TurnDetail {
  id: NodeId
  checks: readonly Check[]
  deliveries: readonly DeliverySnapshot[]
  fieldChanges: readonly { path: string; was: State[string]; now: State[string] }[]
  changes: readonly DomainChange[]
  productChanges: readonly ProductChange[]
  events: readonly string[]
  beats: readonly Beat[]
  brief: Turn<Beat>["brief"]
  products: Record<string, unknown>
  rawProse?: string // the narrator's prose, kept when polish changed it
}
export interface ActiveContextView {
  worldState: WorldState
  products: Record<string, unknown>
  playerCatalog: readonly PlayerCatalogItem[]
}
export type InspectorTrace = readonly Extract<Event, { kind: "call" }>[]

export type TimelineEvent =
  | Exclude<Event, { kind: "call" | "change" | "exchange" }>
  | ({ kind: "change"; updated?: readonly TimelineNode[] } & Change<TimelineNode>)

const fieldChanges = (n: Node, before: State, rules: Rules) =>
  rules.fields
    .filter((f) => !f.hidden && before[f.path] !== n.state[f.path])
    .map((f) => ({ path: f.path, was: before[f.path], now: n.state[f.path] }))

export const timelineNode = (
  n: Node,
  before: State,
  rules: Rules,
  products: readonly Product[],
  media?: NodeMedia,
  packTitle?: (id: string) => string | undefined,
): TimelineNode => ({
  id: n.id,
  parent: n.parent,
  input: n.turn.input,
  invocations: (n.turn.input.invoke ?? []).flatMap((resourceId) => {
    if (!isResourceId(resourceId)) return [] // older journals could store arbitrary invocation strings
    const d = n.turn.deliveries.findLast((d) => d.resourceId === resourceId)
    if (d) return [{ resourceId: d.resourceId, title: d.title, source: d.source }]
    // An explicitly invoked standing pack face lives in the head and has no frozen delivery.
    if (!resourceId.startsWith("pack:")) return []
    const entryId = resourceId.slice("pack:".length)
    return [
      {
        resourceId,
        title: packTitle?.(entryId) ?? "",
        source: "pack" as const,
      },
    ]
  }),
  prose: n.turn.reply
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join(""),
  theater: Object.fromEntries(
    products
      .filter((p) => p.role === "theater" && n.turn.products[p.id] !== undefined)
      .map((p) => [p.id, n.turn.products[p.id]]),
  ),
  ...(media && { media }),
  heading: n.heading,
  end: n.turn.end,
  sibling: n.turn.sibling,
  ...(n.turn.stageRevision && { stageRevision: n.turn.stageRevision }),
  ...(n.turn.stages && { stages: n.turn.stages }),
  ...(!n.turn.stages?.record && n.turn.recordTargets && { recordTargets: n.turn.recordTargets }),
  ...(n.turn.opportunities.length > 0 && { hasOpportunities: true }),
  ...(n.turn.rawProse !== undefined && { canUnpolish: true }),
  deliverySummary: n.delivered.map(({ resourceId, title, source, revision }) => ({
    resourceId,
    title,
    source,
    revision,
  })),
  changeSummary: {
    fields: fieldChanges(n, before, rules).length,
    checks: n.checks.length,
    deliveries: n.delivered.length,
    products: n.worldChanges.length,
  },
})

export const turnDetail = (n: Node, before: State, rules: Rules): TurnDetail => ({
  id: n.id,
  checks: n.checks,
  deliveries: n.delivered,
  fieldChanges: fieldChanges(n, before, rules),
  changes: n.worldChanges,
  productChanges: n.worldChanges.map((c): ProductChange => ({
    id: "product" in c ? c.product : c.collection,
    change:
      c.kind === "insert_entity"
        ? "insert"
        : c.kind === "remove_entity"
          ? "remove"
          : c.kind === "replace"
            ? "replace"
            : "patch",
    value:
      c.kind === "insert_entity"
        ? [c.data]
        : c.kind === "patch_entity"
          ? [{ ...c.prev, ...c.patch }]
          : c.kind === "remove_entity"
            ? [c.prev]
            : c.kind === "patch_record"
              ? deepMerge(c.prev, c.patch)
              : c.value,
  })),
  events: n.events,
  beats: n.turn.beats,
  brief: n.turn.brief,
  products: n.turn.products,
  ...(n.turn.rawProse !== undefined && { rawProse: n.turn.rawProse }),
})

export interface Draft {
  parent: Id | null
  input: Input
  invocations?: readonly InvocationToken[]
  text: string
  prev?: string
  fresh?: boolean // the line is nowhere else (an act): a client that attaches and sees it fail puts it back in the box
}
/** A late subscriber's snapshot of the turn in flight: its stage, the node it is on once one is (what a stage running
 *  there reads: the run, not the node, knows it runs), and the draft open. */
export type Attach = { kind: "attach"; phase: Phase | null; node?: NodeId; draft: Draft | null }
/** A turn failure on the reader. Internal defects carry a log reference. */
export interface Failure {
  message: string
  code?: string
  phase?: Phase
  status?: number
  requestId?: string
  body?: string
  story?: StoryId
  at?: number
}
