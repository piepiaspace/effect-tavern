import {
  isViewInteractive,
  projectFrontendMedia,
  projectFrontendSnapshot,
  toStageHistory,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  FrontendControlSignal,
  FrontendRpcCall,
  FrontendSnapshot,
  FrontendStatus,
  StageTurnEntry,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { effectiveSurface, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { resolveCatalogUrl } from "@effect-tavern/runtime/src/media.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { compileState, fieldMeta, type CompiledState } from "@effect-tavern/runtime/src/state.ts"
import { createMemo, flush } from "solid-js"
import { read } from "../bridge.ts"
import { composition } from "../composition.ts"
import { drafting, isOptimisticCheckout, log, runNode, stage, storyPlan, working } from "../turn-state.ts"
import { path } from "../reading-line.ts"
import { registry } from "../atom.ts"
import { turn } from "../turn.ts"
import { runInFlight } from "../run-id.ts"
import { theme } from "../theme.ts"

const compiledStateCache = new WeakMap<object, CompiledState>()
const compiledStateFor = (card: CardView): CompiledState | undefined => {
  if (!card.state) return undefined
  let hit = compiledStateCache.get(card.state)
  if (!hit) {
    hit = compileState(card.state)
    compiledStateCache.set(card.state, hit)
  }
  return hit
}

const namesOf = (card: CardView): Readonly<Record<string, string>> =>
  card.layer?.names && typeof card.layer.names === "object" ? { ...card.layer.names } : {}

/** The opaque srcdoc sandbox has no base of its own: a host path (`/__media/<sha256>.<ext>`) becomes absolute against
 *  the page's href, never `location.origin`, which is "null" under the app's `mygo://localhost`. https stays as is. */
export const toAbsoluteMediaUrl = (url: string | undefined): string | undefined => {
  if (!url?.startsWith("/") || typeof window === "undefined") return url
  return new URL(url, window.location.href).href
}

const hasProjectionState = (card: CardView | null | undefined, node: Node | undefined): boolean => {
  if (!node) return false
  const compiled = card ? compiledStateFor(card) : undefined
  if (!compiled || compiled.isEmpty) return true
  return node.latestContext !== undefined || node.state !== undefined
}

/**
 * Holds the previous committed branch line while an optimistic checkout is in flight and its target
 * node does not yet carry full state, preventing empty `{}` checkout snapshots followed by spurious
 * cross-branch `state:patch` events.
 */
export const createSettledNodes = (
  card: () => CardView | null | undefined,
  nodes: () => readonly Node[],
  storyId: () => string,
): (() => readonly Node[]) => {
  let lastStory = ""
  let committed: readonly Node[] = []
  return createMemo(() => {
    const sid = storyId()
    const line = nodes()
    // a node written pending is its run's, still in flight: views read the line as it stood before it, until it lands
    const pending = line.at(-1)?.proseStatus === "pending"
    const next = pending ? line.slice(0, -1) : line
    if (sid !== lastStory) {
      lastStory = sid
      committed = next
      return next
    }
    if (pending) return committed
    const head = next.at(-1)
    if (isOptimisticCheckout(registry.get(log)) && committed.length > 0 && head && !hasProjectionState(card(), head)) {
      return committed
    }
    committed = next
    return next
  })
}

export const buildNodeSnapshot = (input: {
  readonly view: ViewSpec
  readonly card: CardView
  readonly node: Node
  readonly turnNumber?: number
  readonly latest: boolean
  readonly interactive: boolean
  readonly status: FrontendStatus
  readonly draftProse?: string
  readonly history?: readonly StageTurnEntry[]
  readonly composer?: { readonly text: string; readonly note: string }
}): FrontendSnapshot => {
  const state = input.node.latestContext?.state ?? input.node.state ?? {}
  const derived = input.node.latestContext?.derived ?? input.node.derived ?? {}
  const compiled = compiledStateFor(input.card)
  const meta = compiled ? fieldMeta(compiled, state) : {}
  const media = projectFrontendMedia({
    catalogs: input.card.catalogs,
    nodeMedia: input.node.media,
    nodeId: input.node.id,
    resolveTarget: (target) => toAbsoluteMediaUrl(resolveCatalogUrl(input.card.catalogs, target, input.card.assets)),
  })
  return projectFrontendSnapshot({
    view: input.view,
    latest: input.latest,
    interactive: input.interactive,
    status: input.status,
    state,
    derived,
    meta,
    theaters: input.node.theater,
    turn: {
      id: input.node.id,
      number: input.turnNumber ?? input.node.id,
      heading: input.node.heading,
      input: { text: input.node.input?.text ?? "", ...(input.node.input?.note ? { note: input.node.input.note } : {}) },
      prose: input.draftProse !== undefined ? input.draftProse : input.node.prose,
      events: input.node.events ?? [],
      proseStatus: input.node.proseStatus,
      ...(input.node.over && { over: input.node.over }),
    },
    names: namesOf(input.card),
    ...(input.history !== undefined ? { history: input.history } : {}),
    media,
    composer: input.composer,
    scheme: theme(),
  })
}

/** The run as the reader's views see it: a memo only a change of phase, busy, streaming, run or plan wakes. The plan is
 *  the server's as it came (a run's frozen one, else the story view's, held whole: card-view.ts), so it is compared by
 *  reference and posted to the frame as it is. */
export const createReaderStatus = (): (() => FrontendStatus) => {
  const phase = read(stage)
  const busy = read(working)
  const open = read(drafting)
  const named = read(runInFlight)
  return createMemo<FrontendStatus>(
    () => {
      const plan = storyPlan()
      return { phase: phase() ?? "idle", busy: busy(), streaming: open(), runId: named(), ...(plan && { plan }) }
    },
    {
      equals: (a, b) =>
        a.phase === b.phase &&
        a.busy === b.busy &&
        a.streaming === b.streaming &&
        a.runId === b.runId &&
        a.plan === b.plan,
    },
  )
}

/** A view's `tavern.stop()` or `tavern.skipStage()`: the player's Stop or skip key, for the run the view named and no
 *  other (one that ended meanwhile, and the one after it, are left alone). A skip with no node is the run's node's. */
export const runReaderControl = (signal: FrontendControlSignal): void => {
  if (signal.runId !== registry.get(runInFlight)) return
  if (signal.action === "stop") return void turn.stop()
  const node = signal.nodeId ?? registry.get(runNode)
  if (node !== null) turn.skipStage(node, signal.stage)
}

export const runReaderRpc = async (
  call: FrontendRpcCall,
  ctx: {
    readonly view: ViewSpec
    readonly card: CardView
  },
  signal?: AbortSignal,
): Promise<FrontendSnapshot | undefined> => {
  if (call.method === "send") {
    await turn.sendAction(
      {
        text: call.text,
        ...(call.note !== undefined ? { note: call.note } : {}),
        ...(call.invoke?.length ? { invoke: call.invoke } : {}),
      },
      signal,
    )
  } else if (call.method === "demand") {
    const headId = registry.get(log).head
    if (headId === null) throw new Error("no-head-node")
    await turn.demandAsync(headId, call.theaterId, signal)
  } else if (call.method === "act") {
    const headId = registry.get(log).head
    if (headId === null) throw new Error("no-head-node")
    await turn.amendAct(
      headId,
      { type: call.type, ...(call.payload !== undefined && { payload: call.payload }) },
      signal,
    )
  } else if (call.method === "retry") {
    const id = call.nodeId ?? registry.get(log).head
    if (id === null) throw new Error("no-head-node")
    await turn.retry(id, signal)
  }
  flush()
  const freshPath = registry.get(path)
  const freshHead = freshPath.at(-1)
  if (!freshHead) return undefined
  const busy = registry.get(working)
  const comp = registry.get(composition)
  return buildNodeSnapshot({
    view: ctx.view,
    card: ctx.card,
    node: freshHead,
    turnNumber: freshPath.length,
    latest: true,
    interactive: isViewInteractive(ctx.view, { head: true, busy }),
    status: {
      phase: registry.get(stage) ?? "idle",
      busy,
      streaming: registry.get(drafting),
      runId: registry.get(runInFlight),
    },
    composer: { text: comp.text, note: comp.note },
    ...(effectiveSurface(ctx.view) === "stage" ? { history: toStageHistory(freshPath) } : {}),
  })
}
