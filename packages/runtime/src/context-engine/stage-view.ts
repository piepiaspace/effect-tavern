import type { CapabilityPack } from "../agents/definition.ts"
// The stage observes one branch at its startup anchor. Neither a probe nor a later commitment changes this view.
import { JsonPatch, type Schema } from "effect"
import type { contextLookup } from "../context.ts"
import type { NodeId } from "../ids.ts"
import { isTurnInput, textOf as proseOf, type Turn } from "../journal.ts"
import { getAtPointer } from "../state-schema.ts"
import { newsState, type CompiledState } from "../state.ts"
import { historyOf } from "../history.ts"
import { memoryEpoch } from "../epoch.ts"
import { turnTranscript, type TranscriptEntry } from "../projection.ts"
import { foldIn } from "../derived.ts"
import { foldTurn, type TurnFold } from "../turn-fold.ts"
import { packRecentTurns, type StoryContextPort } from "./evidence.ts"
import { notesView } from "./notes-host.ts"
import type { Notes } from "./notes.ts"

/** The last `limit` entries of the model transcript over `turns`, scanning backward so only the needed suffix is
 *  projected. All of `turns` may be read, a chapter's break among them included: where reading stops is the caller's
 *  (epoch.ts `transcriptEpoch`, `memoryEpoch`). */
export const tailModelTranscript = (turns: readonly Turn[], limit: number): readonly TranscriptEntry[] => {
  if (limit <= 0 || !turns.length) return []
  const collected: TranscriptEntry[] = []
  let run: { fromNode: NodeId; toNode: NodeId; chunks: (readonly string[])[]; tokens: number } | undefined
  const close = () => {
    if (run && run.chunks.length) {
      collected.push({
        kind: "interlude",
        fromNode: run.fromNode,
        toNode: run.toNode,
        lines: run.chunks.reverse().flat(),
        tokens: run.tokens,
      })
    }
    run = undefined
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    const units = turnTranscript(t)
    const list = units.length ? units : ([undefined] as const)
    for (let j = list.length - 1; j >= 0; j--) {
      const u = list[j]
      if (u?.kind === "exchange") {
        close()
        if (collected.length >= limit) return collected.reverse()
        collected.push(u)
        if (collected.length >= limit) return collected.reverse()
        continue
      }
      run ??= { fromNode: t.id, toNode: t.id, chunks: [], tokens: 0 }
      run.fromNode = t.id
      if (u?.lines.length) {
        run.chunks.push(u.lines)
        run.tokens += u.tokens
      }
    }
  }
  if (collected.length < limit) close()
  return collected.reverse()
}

export type TurnSettler = (prev: Schema.Json, turn: Turn) => Pick<TurnFold, "pre" | "state">

export interface StageViewOptions {
  readonly anchorNodeId?: NodeId | null
  readonly anchorPath?: readonly Turn[]
  /** The turns of `anchorPath` that may be read, its end from some turn on: their text, and the states a diff stands on.
   *  All the story remembers there when absent; none on a turn that opens on a reset, whose probes then find nothing (a
   *  story's stage keeps one set of tools from turn to turn). State still settles over the whole path. */
  readonly transcript?: readonly Turn[]
  /** The history without the player's notes to the narrator: what a dream keeps comes from the story alone. */
  readonly withoutPlayerNotes?: boolean
  readonly evidence?: StoryContextPort
  readonly activeWindowIds?: ReadonlySet<NodeId>
  readonly notes?: Notes
  readonly state?: Schema.Json
  readonly compiled?: CompiledState
  readonly settleTurn?: TurnSettler
  readonly derived?: Readonly<Record<string, unknown>>
  readonly lookup?: ReturnType<typeof contextLookup>
}

export const stageView = (opts: StageViewOptions) => {
  const { compiled, evidence, activeWindowIds } = opts
  const path = opts.anchorPath ?? []
  const anchorNodeId = opts.anchorNodeId === undefined ? (path.at(-1)?.id ?? null) : opts.anchorNodeId
  const end = anchorNodeId === null ? -1 : path.findIndex((t) => t.id === anchorNodeId)
  if (anchorNodeId !== null && end < 0) throw new RangeError("anchor is not on this branch")
  const anchorPath = path.slice(0, end + 1)
  const transcript = opts.transcript ?? memoryEpoch(anchorPath)
  const project = compiled?.visibleState ?? ((s: Schema.Json) => s)
  const state = project(opts.state ?? {})
  const initialState = compiled?.initial
  const settle: TurnSettler = opts.settleTurn ?? (compiled ? foldIn(compiled) : foldTurn)

  const settledRaw: Schema.Json[] = []
  const visibleAtIndex = new Map<number, Schema.Json>()
  let visibleInitial: Schema.Json | undefined
  const getVisibleInitial = () => (visibleInitial ??= project(initialState ?? {}))

  const stateAtTurnIndex = (upToIndex: number): Schema.Json => {
    const target = Math.min(upToIndex, anchorPath.length - 1)
    if (target < 0) return getVisibleInitial()
    const hit = visibleAtIndex.get(target)
    if (hit !== undefined) return hit
    let cur: Schema.Json = settledRaw.length ? settledRaw[settledRaw.length - 1] : (initialState ?? {})
    for (let i = settledRaw.length; i <= target; i++) {
      cur = settle(cur, anchorPath[i]).state
      settledRaw.push(cur)
    }
    const vis = project(settledRaw[target])
    visibleAtIndex.set(target, vis)
    return vis
  }

  const diffFrom = (prev: Schema.Json) => (prev === state ? [] : JsonPatch.get(prev, state))

  const first = transcript.length ? anchorPath.findIndex((t) => t.id === transcript[0].id) : anchorPath.length
  /** What the readable turns began from: the card's own state at the root; past it, the state their first turn opened
   *  on, its passage's patches in. With none readable the turn being written is that first one, and `state` its opening. */
  const openingState = (): Schema.Json => {
    if (first === 0) return getVisibleInitial()
    if (first === anchorPath.length) return state
    stateAtTurnIndex(first - 1)
    return project(settle(settledRaw[first - 1], anchorPath[first]).pre)
  }

  const diffState = (rawSince?: unknown) => {
    if (rawSince === null) {
      return diffFrom(getVisibleInitial())
    }
    if (rawSince === undefined) {
      if (!anchorPath.length) return []
      const prev = anchorPath.length - 2
      return diffFrom(prev >= first ? stateAtTurnIndex(prev) : openingState())
    }
    if (typeof rawSince !== "number" || !Number.isInteger(rawSince)) {
      throw new TypeError("host.state.diff(sinceNodeId?): sinceNodeId must be an integer node id, null, or omitted")
    }
    const idx = anchorPath.findIndex((t) => t.id === rawSince)
    if (idx < first) {
      throw new RangeError(`host.state.diff: node #${rawSince} is not on this branch`)
    }
    return diffFrom(stateAtTurnIndex(idx))
  }

  let turnOfCache: Map<NodeId, { node: Turn; turn: number }> | undefined
  const getTurnOf = () => {
    if (!turnOfCache) {
      turnOfCache = new Map()
      let turn = 0
      for (const node of anchorPath) turnOfCache.set(node.id, { node, turn: isTurnInput(node.input) ? ++turn : turn })
    }
    return turnOfCache
  }

  /** The last entries of the model transcript, as the narrator reads them: a narrated turn each, and the steps with no
   *  prose between two of them as one entry of what they told (its node the last it covers). A run of mechanism steps
   *  never pushes the dialogue out, and the line of a turn that never came to pass is not read. */
  const recentTurns = (rawCount?: unknown, maxBytes?: number) => {
    const requested = typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.floor(rawCount) : 5
    const limit = Math.max(1, Math.min(10, requested))
    const turnOf = getTurnOf()
    return packRecentTurns(
      tailModelTranscript(transcript, limit).map((e) => {
        if (e.kind === "interlude")
          return { nodeId: e.toNode, turn: turnOf.get(e.toNode)!.turn, input: "", told: [...e.lines], prose: "" }
        const { node, turn } = turnOf.get(e.nodeId)!
        const { input, note } = historyOf(node)
        return {
          nodeId: e.nodeId,
          turn,
          input,
          ...(note !== undefined && !opts.withoutPlayerNotes && { note }),
          ...(e.lines.length && { told: [...e.lines] }),
          prose: proseOf(e.assistant),
        }
      }),
      maxBytes,
    )
  }

  const ids = new Set(transcript.map((t) => t.id))
  const window = (aroundNodeId: NodeId, options: { before?: number; after?: number; maxBytes?: number } = {}) => {
    if (!ids.has(aroundNodeId)) throw new RangeError(`node #${aroundNodeId} is not on this branch`)
    const read = evidence!.readHistoryWindow({ ...options, anchorNodeId, aroundNodeId })
    const turns = read.turns.filter((t) => ids.has(t.nodeId))
    return { ...read, turns: opts.withoutPlayerNotes ? turns.map(({ note: _note, ...t }) => t) : turns }
  }
  return {
    anchorNodeId,
    lore: opts.lookup?.snapshot(),
    history:
      opts.anchorPath && evidence
        ? {
            recent: recentTurns,
            window,
            read: (nodeIds: readonly NodeId[]) => {
              if (nodeIds.length > 8) throw new RangeError("Read up to 8 turns at a time.")
              return nodeIds.flatMap(
                (id) => window(id, { before: 0, after: 0, maxBytes: Math.floor(15000 / nodeIds.length) }).turns,
              )
            },
            search: (
              query: string,
              options: { limit?: number; cursor?: string; maxBytes?: number; outsideWindowOnly?: boolean } = {},
            ) => {
              if (!transcript.length) return { anchorNodeId, hits: [], truncated: false }
              const excludeNodeIds =
                options.outsideWindowOnly && activeWindowIds?.size ? [...activeWindowIds] : undefined
              const { nextCursor, ...result } = evidence.searchHistory({
                ...options,
                query,
                anchorNodeId,
                fromNodeId: transcript[0].id,
                ...(excludeNodeIds && { excludeNodeIds }),
                ...(opts.withoutPlayerNotes && { excludePlayerNotes: true }),
              })
              // Still guard against any custom StoryEvidencePort that ignores the pushdown options.
              const over = result.hits.some((h) => !ids.has(h.nodeId))
              return {
                ...result,
                ...(over ? { truncated: false } : nextCursor !== undefined && { nextCursor }),
                hits: result.hits.filter(
                  (h) =>
                    ids.has(h.nodeId) &&
                    !(opts.withoutPlayerNotes && h.kind === "note") &&
                    !(options.outsideWindowOnly && activeWindowIds?.has(h.nodeId)),
                ),
              }
            },
            windowInfo: () => ({
              totalTurns: transcript.length,
              activeFromNodeId: transcript.find((t) => activeWindowIds?.has(t.id))?.id ?? null,
              outsideTurnCount: transcript.filter((t) => !activeWindowIds?.has(t.id)).length,
            }),
          }
        : undefined,
    notes: opts.notes && evidence ? notesView(new Map(opts.notes), evidence) : undefined,
    state:
      opts.state === undefined
        ? undefined
        : {
            current: (pointer?: string) => (pointer ? getAtPointer(state, pointer) : state),
            derived: opts.derived ?? {},
            news: initialState !== undefined ? newsState(project(initialState), state) : undefined,
            diff: diffState,
          },
  } as const
}
export type StageView = ReturnType<typeof stageView>

/** Both protocol surfaces consume this same projection, including the synchronous QuickJS state snapshot. */
export const grantedView = (view: StageView, capabilities: ReadonlySet<CapabilityPack>): StageView => ({
  anchorNodeId: view.anchorNodeId,
  lore: capabilities.has("lore") ? view.lore : undefined,
  history: capabilities.has("history") ? view.history : undefined,
  notes: capabilities.has("notes") ? view.notes : undefined,
  state: capabilities.has("state") ? view.state : undefined,
})
