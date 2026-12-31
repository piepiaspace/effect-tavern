import { filled } from "./prompt-input.ts"
import { JsonPatch, type Schema } from "effect"
import type { DeliverySnapshot, Source } from "./context.ts"
import type { ChronicleProjection } from "./context-engine/chronicle.ts"
import type { NoteMeta, NoteRecallSnapshot } from "./context-engine/notes.ts"
import type { RecalledTurn } from "./context-engine/recalled-history.ts"
import type { Node } from "./derived.ts"
import { transcriptEpoch } from "./epoch.ts"
import { isResourceId, type NodeId, type ResourceId, type RunId, type StoryId } from "./ids.ts"
import type { Msg, Part } from "./fragment.ts"
import { prose as proseOf, shownReply, textOf, type Input, type Turn, type TurnAmendment } from "./journal.ts"
import type { Change, Id } from "./log.ts"
import type { NodeMedia } from "./media.ts"
import { noteDirection } from "./request.ts"
import type { Event, Phase } from "./session.ts"
import type { CompiledState } from "./state.ts"
import { visibleOps } from "./state-walk.ts"
import type { WindowBudgetPolicy, WindowView } from "./budget.ts"
import type { StoryRow } from "./library.ts"
import type { PipelinePolicy, StandingPlan } from "./plan.ts"
import type { ActiveKnotView } from "./storybook.ts"
import type { Theater } from "./theater.ts"
import { tokens } from "./tokens.ts"
import type { Revision } from "./revision.ts"
import type { SourceAt } from "./turn-fold.ts"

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
  /** Where a card has views: its facts by source as a reader may see them (writes to hidden fields left out), and the
   *  seeds card.logic.act has drawn on it (a preview's default seed reads it: frontend/protocol.ts `previewAct`). */
  sources?: readonly SourceView[]
  actCount?: number
  sibling?: Turn["sibling"]
  /** The stages its plan opened, frozen before its first call; none on a static node (a greeting, a passage's
   *  opening). With `stages`, what the turn still owes: a stage opened here with no outcome never ran. */
  plan?: Turn["frozenPlan"]
  stages?: Turn["stages"]
  stageRevision?: number
  /** Which of its two takes `prose` is; none on a turn polish never changed. */
  take?: "original" | "polished"
  deliverySummary: readonly Omit<DeliverySnapshot, "text" | "residency" | "superseded">[]
  changeSummary: { patches: number; deliveries: number; theaters: number }
}

export interface TurnDetail {
  id: NodeId
  deliveries: readonly DeliverySnapshot[]
  recalledNotes?: readonly NoteRecallSnapshot[]
  externalEvidence?: Turn["externalEvidence"]
  recalledHistory?: readonly RecalledTurn[] // the earlier turns its lookup handed the narrator, as it read them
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
  /** The retired-window story chronicle this turn was narrated over, when any turns had left its window. */
  chronicle?: ChronicleProjection
  theaters: Readonly<Record<string, unknown>>
  /** Both takes of the prose, on a turn polish changed. */
  takes?: { readonly original: string; readonly polished: string }
}

/** One source of a node's facts: its pre (with the action it rolled, if any), its record, or one amendment. */
export interface SourceView {
  kind: "pre" | "record" | TurnAmendment["kind"]
  act?: string
  patches: readonly JsonPatch.JsonPatchOperation[]
  events: readonly string[]
  /** Why its patches no longer land (derived.ts `foldIn`); they stay stored, and land again once they fit. */
  dropped?: string
}

/** A node's facts by source and its act count, as a card with views carries them on its timeline node. */
export const sourcesAt = ({ turn: t, dropped }: Pick<Node, "turn" | "dropped">, compiled: CompiledState) => {
  const view = (
    kind: SourceView["kind"],
    at: SourceAt,
    f: { patches: SourceView["patches"]; events?: SourceView["events"]; act?: { type: string }; type?: string },
  ): SourceView => {
    const act = f.act?.type ?? f.type
    const why = dropped?.find((d) => d.at === at)?.reason
    return {
      kind,
      ...(act !== undefined && { act }),
      patches: visibleOps(compiled.representation, f.patches),
      events: f.events ?? [],
      ...(why !== undefined && { dropped: why }),
    }
  }
  const sources = [
    ...(t.pre ? [view("pre", "pre", t.pre)] : []),
    ...(t.record ? [view("record", "record", t.record)] : []),
    ...(t.amendments ?? []).map((a, i) => view(a.kind, i, a)),
  ]
  return { sources, ...(t.actCount ? { actCount: t.actCount } : {}) }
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
  | ({ kind: "change"; updated?: readonly TimelineNode[]; revision: Revision } & Change<TimelineNode>)

export const visiblePatches = (
  compiled: CompiledState,
  before: Schema.Json,
  after: Schema.Json,
): JsonPatch.JsonPatch => {
  if (before === after) return []
  const vb = compiled.visibleState(before)
  const va = compiled.visibleState(after)
  return vb === va ? [] : JsonPatch.get(vb, va)
}

export const timelineNode = (
  n: Node,
  before: Schema.Json,
  compiled: CompiledState,
  theaters: readonly Theater[],
  media?: NodeMedia,
  packTitle?: (id: string) => string | undefined,
  visible: (s: Schema.Json) => Schema.Json = compiled.visibleState,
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
    prose: proseOf(n.turn),
    ...(told.length && { told }),
    theater,
    ...(n.events.length && { events: n.events }),
    ...(media && { media }),
    heading: n.heading,
    proseStatus: n.turn.proseStatus,
    ...(n.turn.over && { over: n.turn.over }),
    sibling: n.turn.sibling,
    ...(n.turn.stageRevision && { stageRevision: n.turn.stageRevision }),
    ...(n.turn.frozenPlan && { plan: n.turn.frozenPlan }),
    ...(n.turn.stages && { stages: n.turn.stages }),
    ...(n.turn.polished && { take: n.turn.polished.shown ? ("polished" as const) : ("original" as const) }),
    deliverySummary: n.delivered.map(({ resourceId, title, source, revision }) => ({
      resourceId,
      title,
      source,
      revision,
    })),
    changeSummary: {
      patches:
        before === n.state
          ? 0
          : (() => {
              const vb = visible(before)
              const va = visible(n.state)
              return vb === va ? 0 : JsonPatch.get(vb, va).length
            })(),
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
  chronicle?: ChronicleProjection,
): TurnDetail => {
  const beforeState = compiled.visibleState(before)
  const afterState = before === n.state ? beforeState : compiled.visibleState(n.state)
  const direction = noteDirection(n.turn.input.note)
  const showChronicle =
    chronicle && (chronicle.entries.length > 0 || chronicle.omittedByBudget > 0 || chronicle.undreamtTurns > 0)
  return {
    id: n.id,
    deliveries: n.delivered,
    ...(n.turn.recalledNotes?.length && { recalledNotes: n.turn.recalledNotes }),
    ...(n.turn.externalEvidence?.length && { externalEvidence: n.turn.externalEvidence }),
    patches: beforeState === afterState ? [] : JsonPatch.get(beforeState, afterState),
    beforeState,
    afterState,
    events: n.events,
    sources: sourcesAt(n, compiled).sources,
    ...(direction && { direction }),
    ...(activeKnots?.length && { activeKnots }),
    notes: [...notes.values()].reverse(),
    freshTurns,
    ...(showChronicle && { chronicle }),
    theaters: n.turn.theaters,
    ...(n.turn.polished && { takes: { original: textOf(n.turn.reply), polished: n.turn.polished.text } }),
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
/** The first event of an action's answer: the id of the run it started (run-gate.ts). */
export type RunStart = { kind: "run"; runId: RunId }

/** Emitted on clean completion of a story SSE stream so clients can patch the story row and standing plan/window
 *  in place without re-fetching `GET /stories` and full `GET /card`. */
export interface StorySync {
  readonly kind: "synced"
  readonly story: StoryRow
  readonly revision: Revision
  readonly plan?: StandingPlan
  readonly window?: WindowView
  readonly pipeline?: PipelinePolicy
}

export interface Failure {
  message: string
  code?: string
  phase?: Phase
  status?: number
  requestId?: string
  body?: string
  story?: StoryId
  at?: number
  /** Whose work had no model to run on (code `no-model`), when the host says. */
  agent?: string
  work?: string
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
const userLine = (t: Turn) => (filled(t.input) ? (t.input.text.trim() ? t.input.text : "Continue.") : undefined)
const fragment = (nodeId: NodeId, lines: readonly string[]): TranscriptUnit[] =>
  lines.length ? [{ kind: "fragment", nodeId, lines, tokens: tokens(lines.join("\n")) }] : []
const unitsMemo = new WeakMap<Turn, readonly TranscriptUnit[]>()
/** A node's raw units: a turn with prose is an exchange, its acts' narrative after it a fragment; a step with no prose
 *  (omitted, pending, failed or stopped before a word) a fragment of what it told; a purely internal one nothing. */
export const turnTranscript = (t: Turn): readonly TranscriptUnit[] => {
  let hit = unitsMemo.get(t)
  if (hit) return hit
  const { before, facts, after } = toldOf(t)
  const prose = proseOf(t)
  const user = userLine(t)
  hit = prose.trim()
    ? [
        {
          kind: "exchange",
          nodeId: t.id,
          ...(user !== undefined && { user }),
          lines: before,
          assistant: shownReply(t),
          tokens: tokens([user ?? "", ...before, prose].join("\n")),
        },
        ...fragment(t.id, after),
      ]
    : fragment(t.id, [...before, ...facts, ...after])
  unitsMemo.set(t, hit)
  return hit
}

/** The model transcript of a path's chapter (`transcriptEpoch`): its raw units, the steps between two exchanges collapsed into one
 *  interlude that covers their whole run, the silent steps in it included; a run that told nothing is nothing. */
export const projectModelTranscript = (path: readonly Turn[], ep?: readonly Turn[]): readonly TranscriptEntry[] => {
  const out: TranscriptEntry[] = []
  let run: { fromNode: NodeId; toNode: NodeId; lines: string[]; tokens: number } | undefined
  const close = () => {
    if (run?.lines.length) out.push({ kind: "interlude", ...run })
    run = undefined
  }
  for (const t of ep ?? transcriptEpoch(path)) {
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

export interface ResolvedTranscriptWindow {
  /** The entries kept, from the cut on. */
  readonly entries: readonly TranscriptEntry[]
  /** The last node cut away; none when nothing is. */
  readonly cutAfter?: NodeId
  /** What the kept entries cost: the recent transcript alone. */
  readonly tokens: number
}

const firstNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.fromNode)
export const lastNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.toNode)
/** The window over a transcript: a pure function of the entries and the budget, so the CLI, the prompt tree, a preview
 *  and a live turn cut the same, before and after a restart, the cache warm or gone. Nothing of it is stored.
 *  Under the ceiling (or with none) everything stays, an opening with no line of the player's included. Past it, the
 *  cut opens only where a node begins and the first exchange after it carries its line, never inside a node's run.
 *  `exact` is the earliest such cut that fits. The cut prefers the path's own resting marks, a stride of tokens apart
 *  from the epoch's start whatever the budget, so it stays put while turns append and moves only once they overflow,
 *  at least a stride on: the first mark at or past `exact`, while what it keeps is at least half the ceiling; else
 *  `exact` itself, so a small budget is held to the exchange. Raising the budget never moves the cut later; a ceiling
 *  short of the last exchange keeps nothing. Node ids grow along a path. */
export const resolveDeterministicWindow = (
  entries: readonly TranscriptEntry[],
  policy: WindowBudgetPolicy,
): ResolvedTranscriptWindow => {
  const n = entries.length
  const before = Array<number>(n + 1).fill(0) // the tokens of the entries before each, from the epoch's start
  for (let i = 0; i < n; i++) before[i + 1] = before[i] + entries[i].tokens
  const total = before[n]
  // no ceiling (null; a caller's Infinity or NaN bounds nothing either), or one the whole epoch fits under
  if (policy.ceiling === null || !Number.isFinite(policy.ceiling) || total <= policy.ceiling)
    return { entries, tokens: total }
  const opens = Array<boolean>(n + 1).fill(true) // the next exchange carries its line
  for (let i = n - 1; i >= 0; i--) {
    const e = entries[i]
    opens[i] = e.kind === "exchange" ? e.user !== undefined : opens[i + 1]
  }
  const cuts = (i: number) => i === n || (i > 0 && opens[i] && firstNode(entries[i]) !== lastNode(entries[i - 1]))
  const stride = Math.max(1, policy.stride)
  const rests: number[] = []
  for (let i = 1, last = 0; i < n; i++) if (cuts(i) && before[i] >= before[last] + stride) rests.push((last = i))
  const ceiling = Math.max(0, policy.ceiling)
  let exact = n
  for (let i = 1; i < n; i++)
    if (cuts(i) && total - before[i] <= ceiling) {
      exact = i
      break
    }
  const rest = rests.find((r) => r >= exact)
  const start = rest !== undefined && total - before[rest] >= Math.floor(ceiling / 2) ? rest : exact
  return {
    entries: entries.slice(start),
    ...(start > 0 && { cutAfter: lastNode(entries[start - 1]) }),
    tokens: total - before[start],
  }
}

/** The window as the narrator's messages: each entry, an exchange's own told lines between its line and its prose
 *  (where they stood when it was narrated). request.ts words them. */
export const narratorMessages = (entries: readonly TranscriptEntry[]): Msg[] => {
  const interlude = (lines: readonly string[], from: NodeId, to: NodeId): Msg => ({
    role: "system",
    text: lines.join("\n"),
    interlude: { from, to },
    source: { kind: "story", label: "interlude", nodeId: from, nodes: { from, to } },
  })
  return entries.flatMap((e): Msg[] =>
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
  )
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
