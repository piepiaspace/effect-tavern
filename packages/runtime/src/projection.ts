import { JsonPatch, type Schema } from "effect"
import type { DeliverySnapshot, Source } from "./context.ts"
import type { NoteMeta, NoteRecallSnapshot } from "./context-engine/notes.ts"
import type { Node } from "./derived.ts"
import { isResourceId, type NodeId, type ResourceId, type RunId, type StoryId } from "./ids.ts"
import type { Input, Turn, TurnAmendment } from "./journal.ts"
import type { Change, Id } from "./log.ts"
import type { NodeMedia } from "./media.ts"
import { noteDirection } from "./request.ts"
import type { Event, Phase } from "./session.ts"
import type { CompiledState } from "./state.ts"
import type { ActiveKnotView } from "./storybook.ts"
import type { Theater } from "./theater.ts"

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
  latestContext?: { state: Schema.Json; derived: Readonly<Record<string, Schema.Json>> }
  state?: Schema.Json
  derived?: Readonly<Record<string, Schema.Json>>
  events?: readonly string[]
  /** What the node's acts told of themselves (its pre's, then each act amended on it): a node with no prose reads them
   *  in its place. */
  narrative?: readonly string[]
  applicableViews?: readonly string[]
  id: NodeId
  parent: NodeId | null
  input: Turn["input"]
  invocations: readonly InvocationToken[]
  prose: string
  theater: Record<string, unknown>
  media?: NodeMedia
  heading?: string
  proseStatus: Turn["proseStatus"]
  over?: "passage" | "rule"
  sibling?: Turn["sibling"]
  stages?: Turn["stages"]
  stageRevision?: number
  canUnpolish?: boolean
  deliverySummary: readonly Omit<DeliverySnapshot, "text" | "residency" | "superseded">[]
  changeSummary: { patches: number; deliveries: number; theaters: number }
}

export interface TurnDetail {
  id: NodeId
  deliveries: readonly DeliverySnapshot[]
  recalledNotes?: readonly NoteRecallSnapshot[]
  patches: readonly JsonPatch.JsonPatchOperation[]
  beforeState: Schema.Json
  afterState: Schema.Json
  events: readonly string[]
  /** What the node wrote, by source, in the order its fold reads them; writes to hidden fields left out. */
  sources: readonly SourceView[]
  direction?: string
  activeKnots?: readonly ActiveKnotView[]
  freshTurns: number // turns on this branch since its notes were last kept
  notes: readonly NoteMeta[] // in force here, the last written first; a body is read on its own (`NoteText`)
  theaters: Readonly<Record<string, unknown>>
  rawProse?: string
}

/** One source of a node's facts: its pre (with the action it rolled, if any), its record, or one amendment. */
export interface SourceView {
  kind: "pre" | "record" | TurnAmendment["kind"]
  act?: string
  patches: readonly JsonPatch.JsonPatchOperation[]
  events: readonly string[]
}

const told = (t: Turn): readonly string[] => [
  ...(t.pre?.narrative ?? []),
  ...(t.amendments ?? []).flatMap((a) => (a.kind === "act" ? (a.narrative ?? []) : [])),
]

const sourcesOf = (t: Turn, compiled: CompiledState): SourceView[] => {
  const visible = (ops: readonly JsonPatch.JsonPatchOperation[]) =>
    ops.filter((op) => !compiled.resolvePointer(op.path)?.annotations.hidden)
  const view = (
    kind: SourceView["kind"],
    f: { patches: SourceView["patches"]; events?: SourceView["events"]; act?: { type: string }; type?: string },
  ): SourceView => {
    const act = f.act?.type ?? f.type
    return { kind, ...(act !== undefined && { act }), patches: visible(f.patches), events: f.events ?? [] }
  }
  return [
    ...(t.pre ? [view("pre", t.pre)] : []),
    ...(t.record ? [view("record", t.record)] : []),
    ...(t.amendments ?? []).map((a) => view(a.kind, a)),
  ]
}

/** One note's body, and the one it replaced while that is still kept. */
export interface NoteText {
  key: string
  body: string
  before?: string
}

export interface ActiveContextView {
  state: Schema.Json
  derived: Readonly<Record<string, Schema.Json>>
  playerCatalog: readonly PlayerCatalogItem[]
}

export type InspectorTrace = readonly Extract<Event, { kind: "call" }>[]

export type TimelineEvent =
  | Exclude<Event, { kind: "call" | "change" | "exchange" }>
  | ({ kind: "change"; updated?: readonly TimelineNode[] } & Change<TimelineNode>)

export const visiblePatches = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): JsonPatch.JsonPatch =>
  JsonPatch.get(compiled.visibleState(before), compiled.visibleState(after))

export const timelineNode = (
  n: Node,
  before: Schema.Json,
  compiled: CompiledState,
  theaters: readonly Theater[],
  media?: NodeMedia,
  packTitle?: (id: string) => string | undefined,
): TimelineNode => {
  const theater = Object.fromEntries(
    theaters.filter((t) => n.turn.theaters[t.id] !== undefined).map((t) => [t.id, n.turn.theaters[t.id]]),
  )
  return {
    id: n.id,
    parent: n.parent,
    input: n.turn.input,
    invocations: (n.turn.input.invoke ?? []).flatMap((resourceId) => {
      if (!isResourceId(resourceId)) return []
      const d = n.turn.deliveries.findLast((d) => d.resourceId === resourceId)
      if (d) return [{ resourceId: d.resourceId, title: d.title, source: d.source }]
      if (!resourceId.startsWith("pack:")) return []
      const entryId = resourceId.slice("pack:".length)
      return [{ resourceId, title: packTitle?.(entryId) ?? "", source: "pack" as const }]
    }),
    prose: n.turn.reply
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
      .join(""),
    theater,
    ...(n.events.length && { events: n.events }),
    ...(told(n.turn).length && { narrative: told(n.turn) }),
    ...(media && { media }),
    heading: n.heading,
    proseStatus: n.turn.proseStatus,
    ...(n.turn.over && { over: n.turn.over }),
    sibling: n.turn.sibling,
    ...(n.turn.stageRevision && { stageRevision: n.turn.stageRevision }),
    ...(n.turn.stages && { stages: n.turn.stages }),
    ...(n.turn.rawProse !== undefined && { canUnpolish: true }),
    deliverySummary: n.delivered.map(({ resourceId, title, source, revision }) => ({
      resourceId,
      title,
      source,
      revision,
    })),
    changeSummary: {
      patches: visiblePatches(compiled, before, n.state).length,
      deliveries: n.delivered.length,
      theaters: Object.keys(theater).length,
    },
  }
}

export const turnDetail = (
  n: Node,
  before: Schema.Json,
  compiled: CompiledState,
  notes: ReadonlyMap<string, NoteMeta> = new Map(),
  freshTurns = 0,
  activeKnots?: readonly ActiveKnotView[],
): TurnDetail => {
  const beforeState = compiled.visibleState(before)
  const afterState = compiled.visibleState(n.state)
  const direction = noteDirection(n.turn.input.note)
  return {
    id: n.id,
    deliveries: n.delivered,
    ...(n.turn.recalledNotes?.length && { recalledNotes: n.turn.recalledNotes }),
    patches: JsonPatch.get(beforeState, afterState),
    beforeState,
    afterState,
    events: n.events,
    sources: sourcesOf(n.turn, compiled),
    ...(direction && { direction }),
    ...(activeKnots?.length && { activeKnots }),
    notes: [...notes.values()].reverse(),
    freshTurns,
    theaters: n.turn.theaters,
    ...(n.turn.rawProse !== undefined && { rawProse: n.turn.rawProse }),
  }
}

export interface Draft {
  parent: Id | null
  input: Input
  invocations?: readonly InvocationToken[]
  text: string
  fresh?: boolean
}

/** A late subscriber's snapshot of the run in flight (`GET /turn`), with the run's id; `runId` is null when there is
 *  none, only a failure nobody heard. */
export type Attach = { kind: "attach"; runId: RunId | null; phase: Phase | null; node?: NodeId; draft: Draft | null }
/** The first event of an action's answer: the id of the run it started (server turn.ts). */
export type RunStart = { kind: "run"; runId: RunId }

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
