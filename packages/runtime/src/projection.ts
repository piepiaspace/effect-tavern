import { JsonPatch, type Schema } from "effect"
import type { DeliverySnapshot, Source } from "./context.ts"
import type { NoteMeta, NoteRecallSnapshot } from "./context-engine/notes.ts"
import type { Node } from "./derived.ts"
import { isResourceId, type NodeId, type ResourceId, type RunId, type StoryId } from "./ids.ts"
import type { Msg, Part } from "./fragment.ts"
import { textOf, type Input, type Turn, type TurnAmendment } from "./journal.ts"
import type { Change, Id } from "./log.ts"
import type { NodeMedia } from "./media.ts"
import { noteDirection } from "./request.ts"
import type { Event, Phase } from "./session.ts"
import type { CompiledState } from "./state.ts"
import type { ActiveKnotView } from "./storybook.ts"
import type { Theater } from "./theater.ts"
import { tokens } from "./tokens.ts"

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
  applicableViews?: readonly string[]
  id: NodeId
  parent: NodeId | null
  input: Turn["input"]
  invocations: readonly InvocationToken[]
  prose: string
  /** What the node told of the world in its creator's words, as the model transcript reads it. */
  told?: readonly string[]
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
  const told = turnTranscript(n.turn).flatMap((u) => u.lines)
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
    prose: textOf(n.turn.reply),
    ...(told.length && { told }),
    theater,
    ...(n.events.length && { events: n.events }),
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

// ───────── The path's three projections ─────────
// One path, read three ways. The timeline (`timelineNode`, a node each, session.ts `timeline`) keeps every node, a step
// that wrote no prose included, each one to go back to. The model transcript is what the narrator reads: a turn's
// line and prose, and between two turns the world's own steps folded into one `<world_interlude>` of what their creator
// told of them, cut to the budget by a pure function of the path. The reader stream is what a reader lists.

/** What a node told of the world in its creator's words, by when: its pre's narrative (before its prose), the facts its
 *  command set down, and each act's narrative after it landed. Never an event id, never the player's unresolved line. */
const toldOf = (t: Turn) => ({
  before: t.pre?.narrative ?? [],
  facts: factsOf(t.facts),
  after: (t.amendments ?? []).flatMap((a) => (a.kind === "act" ? (a.narrative ?? []) : [])),
})
const factsOf = (facts: string | undefined) => (facts?.trim() ? [facts.trim()] : [])
/** A node's told lines as `turnTranscript` carries them (facts only with no prose), from the parts a store keeps. */
type ToldParts = { before?: readonly string[]; facts?: string; after?: readonly string[]; prose: string }
export const toldLines = (o: ToldParts): string[] => [
  ...(o.before ?? []),
  ...(o.prose.trim() ? [] : factsOf(o.facts)),
  ...(o.after ?? []),
]

/** One entry of the model transcript: an exchange (a turn's line, what its own action told before the prose, the prose),
 *  or an interlude: the told lines of the steps with no prose between two exchanges, with the nodes it covers. */
export type TranscriptEntry =
  | {
      readonly kind: "exchange"
      readonly nodeId: NodeId
      readonly user?: string
      readonly lines: readonly string[]
      readonly assistant: readonly Part[]
      readonly tokens: number
    }
  | {
      readonly kind: "interlude"
      readonly fromNode: NodeId
      readonly toNode: NodeId
      readonly lines: readonly string[]
      readonly tokens: number
    }
/** A node's raw unit of the transcript, before adjacent fragments collapse. */
export type TranscriptUnit =
  | Extract<TranscriptEntry, { kind: "exchange" }>
  | { readonly kind: "fragment"; readonly nodeId: NodeId; readonly lines: readonly string[]; readonly tokens: number }

/** The player's line as the narrator read it: a note or an invocation alone reads "Continue."; none on a greeting. */
const userLine = (t: Turn) =>
  t.input.text || t.input.note || t.input.invoke?.length
    ? t.input.text.trim()
      ? t.input.text
      : "Continue."
    : undefined
const fragment = (nodeId: NodeId, lines: readonly string[]): TranscriptUnit[] =>
  lines.length ? [{ kind: "fragment", nodeId, lines, tokens: tokens(lines.join("\n")) }] : []
const unitsMemo = new WeakMap<Turn, readonly TranscriptUnit[]>()
/** A node's raw units: a turn with prose is an exchange, its acts' narrative after it a fragment; a step with no prose
 *  (omitted, pending, failed or stopped before a word) a fragment of what it told; a purely internal one nothing. */
export const turnTranscript = (t: Turn): readonly TranscriptUnit[] => {
  let hit = unitsMemo.get(t)
  if (hit) return hit
  const { before, facts, after } = toldOf(t)
  const prose = textOf(t.reply)
  const user = userLine(t)
  hit = prose.trim()
    ? [
        {
          kind: "exchange",
          nodeId: t.id,
          ...(user !== undefined && { user }),
          lines: before,
          assistant: t.reply,
          tokens: tokens([user ?? "", ...before, prose].join("\n")),
        },
        ...fragment(t.id, after),
      ]
    : fragment(t.id, [...before, ...facts, ...after])
  unitsMemo.set(t, hit)
  return hit
}

/** The path's last passage boundary: where the transcript starts. The state still folds over the whole path. */
export const boundaryIndex = (path: readonly Turn[]) =>
  Math.max(
    0,
    path.findLastIndex((t) => t.boundary === true),
  )
export const epoch = (path: readonly Turn[]) => path.slice(boundaryIndex(path))

/** The model transcript of a path's epoch: its raw units, the steps between two exchanges collapsed into one
 *  interlude that covers their whole run, the silent steps in it included; a run that told nothing is nothing. */
export const projectModelTranscript = (path: readonly Turn[]): readonly TranscriptEntry[] => {
  const out: TranscriptEntry[] = []
  let run: { fromNode: NodeId; toNode: NodeId; lines: string[]; tokens: number } | undefined
  const close = () => {
    if (run?.lines.length) out.push({ kind: "interlude", ...run })
    run = undefined
  }
  for (const t of epoch(path)) {
    const units = turnTranscript(t)
    for (const u of units.length ? units : [undefined]) {
      if (u?.kind === "exchange") {
        close()
        out.push(u)
        continue
      }
      run ??= { fromNode: t.id, toNode: t.id, lines: [], tokens: 0 }
      run.toNode = t.id
      run.lines.push(...(u?.lines ?? []))
      run.tokens += u?.tokens ?? 0
    }
  }
  close()
  return out
}

/** The budget a window is cut to. The model's capacity sets it today (`policyFor`); a ceiling of the player's own would
 *  be another source of the same value. */
export interface WindowBudgetPolicy {
  /** The most the window holds, the standing head included, in tokens. */
  readonly ceiling: number
  /** The window's tail past its last handoff at which the next handoff is prewarmed (dreamer.ts `prepareHandoff`). */
  readonly prewarm: number
  /** The fewest exchanges a cut keeps, whatever it costs; interludes never count. */
  readonly keep: number
}
export const DEFAULT_CONTEXT_TOKENS = 128_000
export const PREWARM_CAP = 32_000
export const CEILING_CAP = 48_000
export const MIN_KEEP_EXCHANGES = 4
const SHARE = 0.5
const RESERVE = 8_000
/** The budget for a model's context window: `threshold` of it, less a reserve, capped; at 1 the window is never cut. */
export const policyFor = (contextTokens?: number, threshold = SHARE): WindowBudgetPolicy => {
  const ratio = Number.isFinite(threshold) ? Math.max(0.1, Math.min(1, threshold)) : SHARE
  if (ratio >= 1) return { ceiling: Infinity, prewarm: Infinity, keep: MIN_KEEP_EXCHANGES }
  const budget = Math.floor((contextTokens ?? DEFAULT_CONTEXT_TOKENS) * ratio)
  const ceiling = Math.min(CEILING_CAP, Math.max(0, budget - Math.min(RESERVE, Math.floor(budget * 0.25))))
  return { ceiling, prewarm: Math.min(PREWARM_CAP, Math.floor((ceiling * 2) / 3)), keep: MIN_KEEP_EXCHANGES }
}

export interface ResolvedTranscriptWindow {
  /** The entries kept, from the cut on. */
  readonly entries: readonly TranscriptEntry[]
  /** The handoff that stands for what fell before the cut, with the nodes it covers. */
  readonly summary?: { readonly from: NodeId; readonly to: NodeId; readonly text: string }
  /** The last node cut away; none when nothing is. */
  readonly cutAfter?: NodeId
  /** What the window costs, the standing head included. */
  readonly tokens: number
  /** What it costs past its last handoff (all of it when none falls inside): what the next handoff would cover. */
  readonly uncovered: number
}

const firstNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.fromNode)
const lastNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.toNode)
/** The window over a transcript: a pure function of the entries, the handoffs on their nodes, the standing head and the
 *  budget, so the CLI, the prompt tree, a preview and a live turn cut the same, before and after a restart. Nothing of
 *  it is stored. A cut rests right after a handoff (the summary then meets the window with no gap), the earliest that
 *  fits; with none that fits it keeps the most that does; and it never drops below `keep` exchanges nor opens on prose
 *  whose line it dropped. Node ids grow along a path. The cut only moves back as the budget grows. */
export const resolveDeterministicWindow = (
  entries: readonly TranscriptEntry[],
  handoffsByNode: ReadonlyMap<NodeId, string>,
  headTokens: number,
  policy: WindowBudgetPolicy,
): ResolvedTranscriptWindow => {
  const n = entries.length
  const suffix = Array<number>(n + 1).fill(0)
  const exchanges = Array<number>(n + 1).fill(0)
  const opens = Array<boolean>(n + 1).fill(true) // the next exchange carries its line
  for (let i = n - 1; i >= 0; i--) {
    const e = entries[i]
    suffix[i] = suffix[i + 1] + e.tokens
    exchanges[i] = exchanges[i + 1] + (e.kind === "exchange" ? 1 : 0)
    opens[i] = e.kind === "exchange" ? e.user !== undefined : opens[i + 1]
  }
  const fits = (i: number) => headTokens + suffix[i] <= policy.ceiling
  let maxStart = 0
  for (let i = n - 1; i > 0; i--)
    if (exchanges[i] >= Math.max(1, policy.keep) && opens[i]) {
      maxStart = i
      break
    }
  // each handoff's checkpoint: the entry after the one that ends on its node (or the one it falls inside, read again)
  const after = [...handoffsByNode.keys()].map((h) => {
    const e = entries.findIndex((x) => lastNode(x) >= h)
    return { h, at: e < 0 ? n : lastNode(entries[e]) === h ? e + 1 : e }
  })
  const valid = (i: number) => i > 0 && i <= maxStart && opens[i]
  let start = 0
  if (!fits(0)) {
    const rests = after.filter((c) => valid(c.at)).map((c) => c.at)
    start = Math.min(...rests.filter(fits))
    if (!Number.isFinite(start)) {
      start = maxStart
      for (let i = 1; i < maxStart; i++)
        if (valid(i) && fits(i)) {
          start = i
          break
        }
    }
  }
  const covering = after.filter((c) => c.at > 0 && c.at <= start).sort((a, b) => b.h - a.h)[0]
  const text = covering && handoffsByNode.get(covering.h)?.trim()
  const lastRest = Math.max(start, ...after.map((c) => c.at))
  return {
    entries: entries.slice(start),
    ...(text && { summary: { from: firstNode(entries[0]), to: covering.h, text } }),
    ...(start > 0 && { cutAfter: lastNode(entries[start - 1]) }),
    tokens: headTokens + suffix[start],
    uncovered: headTokens + suffix[Math.min(n, lastRest)],
  }
}

/** The window as the narrator's messages: the summary, then each entry, an exchange's own told lines between its line
 *  and its prose (where they stood when it was narrated). request.ts words them. */
export const narratorMessages = (w: ResolvedTranscriptWindow): Msg[] => {
  const interlude = (lines: readonly string[], from: NodeId, to: NodeId): Msg => ({
    role: "system",
    text: lines.join("\n"),
    interlude: { from, to },
    source: { kind: "story", label: "interlude", nodeId: from, nodes: { from, to } },
  })
  const sum = w.summary
  return [
    ...(sum
      ? [
          {
            role: "system",
            text: sum.text,
            summaryRange: { from: sum.from, to: sum.to },
            source: { kind: "story", label: "summary", summaryRange: { from: sum.from, to: sum.to } },
          } satisfies Msg,
        ]
      : []),
    ...w.entries.flatMap((e): Msg[] =>
      e.kind === "interlude"
        ? [interlude(e.lines, e.fromNode, e.toNode)]
        : [
            ...(e.user !== undefined
              ? [
                  {
                    role: "user",
                    text: e.user,
                    nodeId: e.nodeId,
                    source: { kind: "story", label: "turn.input", nodeId: e.nodeId },
                  } satisfies Msg,
                ]
              : []),
            ...(e.lines.length ? [interlude(e.lines, e.nodeId, e.nodeId)] : []),
            {
              role: "assistant",
              text: textOf(e.assistant),
              parts: e.assistant,
              nodeId: e.nodeId,
              source: { kind: "story", label: "turn.reply", nodeId: e.nodeId },
            },
          ],
    ),
  ]
}

/** What a reader lists for a node: a turn as itself, prose or the prose it is still owed; a step whose plan wrote no
 *  prose as one compact line, its told lines when its creator wrote any, else its events. */
export type ReaderItem<N> =
  | { readonly kind: "turn"; readonly node: N }
  | { readonly kind: "step"; readonly node: N; readonly told: readonly string[]; readonly events: readonly string[] }
export const projectReaderStream = <N extends Pick<TimelineNode, "prose" | "proseStatus" | "told" | "events">>(
  nodes: readonly N[],
): ReaderItem<N>[] =>
  nodes.map((node) =>
    node.proseStatus === "omitted" && !node.prose.trim()
      ? { kind: "step", node, told: node.told ?? [], events: node.told?.length ? [] : (node.events ?? []) }
      : { kind: "turn", node },
  )
