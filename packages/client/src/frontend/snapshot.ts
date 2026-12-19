import { committedTurn, readerLine, type TurnMedia } from "@effect-tavern/runtime/src/frontend/history.ts"
import { inFlightDraft, isViewInteractive, snapshotAt } from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  CommittedTurnView,
  FrontendControlSignal,
  FrontendRpcCall,
  FrontendSnapshot,
  FrontendStatus,
  InFlightDraftView,
  PreviewActResult,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { RunId, type NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { resolveCatalogUrl } from "@effect-tavern/runtime/src/media.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { compileState, type CompiledState } from "@effect-tavern/runtime/src/state.ts"
import { Schema } from "effect"
import { createMemo, flush } from "solid-js"
import { read } from "../bridge.ts"
import { storyCard } from "../card-view.ts"
import { composition } from "../composition.ts"
import {
  draft,
  drafting,
  emptyStory,
  isOptimisticCheckout,
  log,
  revision,
  runNode,
  stage,
  storyPlan,
  working,
} from "../turn-state.ts"
import { childrenByParent, path } from "../reading-line.ts"
import { registry } from "../atom.ts"
import { turn } from "../turn.ts"
import { runInFlight } from "../run-id.ts"
import { theme } from "../theme.ts"
import { callStory } from "../route.ts"
import { responseValue } from "../response.ts"
import * as wire from "../wire.ts"
import { RpcRefused, type RpcAnswer } from "@effect-tavern/runtime/src/frontend/host.ts"

// The wire history exposes IDs as plain numbers; keep the browser import type-only and validate before map lookup.
const nodeIdFromWire = Schema.Natural.pipe(Schema.brand("NodeId"))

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

/**
 * Holds the previous committed branch line while an optimistic checkout is in flight. Views receive its
 * authoritative snapshot only after the server confirms the move.
 */
export const createSettledNodes = (nodes: () => readonly Node[], storyId: () => string): (() => readonly Node[]) => {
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
    if (isOptimisticCheckout(registry.get(log)) && committed.length > 0) return committed
    committed = next
    return next
  })
}

/** The card's pictures as its views' turns and snapshots carry them: one per card, so a turn's entry stays the same. */
const turnMedias = new WeakMap<CardView, TurnMedia>()
const turnMedia = (card: CardView): TurnMedia => {
  let hit = turnMedias.get(card)
  if (!hit) {
    hit = {
      ...(card.catalogs && { catalogs: card.catalogs }),
      resolveTarget: (target) => toAbsoluteMediaUrl(resolveCatalogUrl(card.catalogs, target, card.assets)),
    }
    turnMedias.set(card, hit)
  }
  return hit
}

/** A node's floor: its place on its line, the root 1; none (an empty line) 0. */
export const floorOf = (nodes: ReadonlyMap<NodeId, Node>, id: NodeId | null): number => {
  let n = 0
  for (let at = id; at !== null && n <= nodes.size; at = nodes.get(at)?.parent ?? null) n++
  return n
}

/** A turn's versions: the committed turns under its parent, oldest first (a sibling still being written is its run's). */
const siblingsOf = (n: Node): readonly number[] =>
  (registry.get(childrenByParent).get(n.parent) ?? [n]).filter((s) => s.proseStatus !== "pending").map((s) => s.id)

/** The committed line up to `id` (root first), as a view's history reads it. */
const lineTo = (nodes: ReadonlyMap<NodeId, Node>, id: NodeId, media: TurnMedia): readonly CommittedTurnView[] => {
  const chain: Node[] = []
  for (let at: NodeId | null = id; at !== null && chain.length <= nodes.size;) {
    const n = nodes.get(at)
    if (!n) break
    chain.unshift(n)
    at = n.parent
  }
  return readerLine(chain, siblingsOf, media).line
}

/** A view's snapshot of the committed turn it stands on (`node`; none on an empty story: the card's starting state),
 *  at its floor. `line`: the committed line up to it, read only by a view that declares `history` (the host cuts the
 *  window). The run in flight is the sandbox's to fill in (surfaces.tsx), as it stands when the snapshot is sent. */
export const buildNodeSnapshot = (input: {
  readonly view: ViewSpec
  readonly card: CardView
  readonly node: Node | undefined
  readonly number?: number
  readonly line?: readonly CommittedTurnView[]
  readonly latest: boolean
  readonly interactive: boolean
  readonly status: FrontendStatus
  readonly composer?: { readonly text: string; readonly note: string }
}): FrontendSnapshot => {
  const node = input.node
  const compiled = compiledStateFor(input.card)
  const media = turnMedia(input.card)
  const last = input.line?.at(-1)
  const turnView = !node
    ? null
    : last?.id === node.id
      ? last
      : committedTurn(node, input.number ?? floorOf(registry.get(log).nodes, node.id), siblingsOf(node), media)
  return snapshotAt({
    view: input.view,
    node,
    ...(compiled && { compiledState: compiled }),
    // an empty story: the card's starting state and what its code derives from it, as the story's host read them
    ...(!node && { empty: registry.get(emptyStory) }),
    ...media,
    latest: input.latest,
    interactive: input.interactive,
    status: input.status,
    revision: registry.get(revision) ?? "",
    turn: turnView,
    draft: null,
    ...(input.view.history !== undefined && {
      history: input.line ?? (node ? lineTo(registry.get(log).nodes, node.id, media) : []),
    }),
    names: namesOf(input.card),
    composer: input.composer,
    scheme: theme(),
  })
}

/** The committed line as the reader's head views read it: the settled path (a pending head is the run's), at floors. */
export const createReaderLine = (settled: () => readonly Node[]): (() => readonly CommittedTurnView[]) => {
  const versions = read(childrenByParent)
  return createMemo(() => {
    versions()
    const card = storyCard.current
    return readerLine(settled(), siblingsOf, card ? turnMedia(card) : undefined).line
  })
}

/** The run in flight as a view sees it, apart from the line: where its turn will stand and its node once written. A
 *  memo that a frame of prose does not wake: the text goes on its own (`createReaderDraftText`). */
export const createReaderDraft = (): (() => InFlightDraftView | null) => {
  const d = read(draft)
  const named = read(runInFlight)
  const phase = read(stage)
  const at = read(runNode)
  const l = read(log)
  return createMemo<InFlightDraftView | null>(
    () => {
      const cur = d()
      const runId = named()
      if (!cur || runId === null) return null
      const nodes = l().nodes
      const on = at()
      const written = on !== null ? nodes.get(on) : undefined
      return inFlightDraft({
        runId,
        phase: phase() ?? "lookup",
        parentId: cur.parent,
        parentNumber: floorOf(nodes, cur.parent),
        input: cur.input,
        text: "",
        ...(written?.proseStatus === "pending" && { pending: written }),
      })
    },
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.runId === b.runId &&
          a.parentId === b.parentId &&
          a.targetNumber === b.targetNumber &&
          a.phase === b.phase &&
          a.nodeId === b.nodeId &&
          a.events.length === b.events.length &&
          a.told.length === b.told.length),
    },
  )
}
export const createReaderDraftText = (): (() => string) => {
  const d = read(draft)
  return () => d()?.text ?? ""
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
  if (signal.action === "stop") return void turn.stop(RunId.make(signal.runId))
  const node = signal.nodeId ?? registry.get(runNode)
  if (node !== null) turn.skipStage(node, signal.stage)
}

/** The snapshot of a head view as the client holds the story now: what a call's answer carries. */
const readerSnapshot = (view: ViewSpec, card: CardView): FrontendSnapshot => {
  const { line } = readerLine(registry.get(path), siblingsOf, turnMedia(card))
  const nodes = registry.get(log).nodes
  const head = line.at(-1)
  const busy = registry.get(working)
  const comp = registry.get(composition)
  const plan = storyPlan()
  return buildNodeSnapshot({
    view,
    card,
    node: head ? nodes.get(Schema.decodeUnknownSync(nodeIdFromWire)(head.id)) : undefined,
    line,
    latest: true,
    interactive: isViewInteractive(view, { head: true, busy }),
    status: {
      phase: registry.get(stage) ?? "idle",
      busy,
      streaming: registry.get(drafting),
      runId: registry.get(runInFlight),
      ...(plan && { plan }),
    },
    composer: { text: comp.text, note: comp.note },
  })
}

/** `card.logic.act` previewed through the world's door (`/capabilities/world/act`), the one an HTTP caller and the CLI
 *  use: on the given state or the view's, the seed the act would draw if done now (the head's next, or the first
 *  turn's on an empty story) unless one is given. Nothing is written. */
const previewAct = async (
  call: Extract<FrontendRpcCall, { method: "previewAct" }>,
  card: CardView,
  state: unknown,
): Promise<PreviewActResult> => {
  const l = registry.get(log)
  const head = l.head !== null ? l.nodes.get(l.head) : undefined
  const out = await responseValue<PreviewActResult & { actCount: number }>(
    await callStory("/api/capabilities/world/act", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(card.state !== undefined && { stateSpec: card.state }),
        ...(card.logic !== undefined && { logic: card.logic }),
        state: call.state ?? state,
        action: call.action,
        node: head?.id ?? l.next,
        actCount: head?.actCount ?? 0,
        ...(call.seed !== undefined && { seed: call.seed }),
      }),
    }),
  )
  return {
    state: out.state,
    derived: out.derived,
    patches: out.patches,
    events: out.events,
    ...(out.narrative && { narrative: out.narrative }),
    seed: out.seed,
  }
}

/** A head view's call: a command of the story's algebra run as the reader's own keys run it, or a read. A command
 *  refused as stale reads the story again and gives the view the snapshot of it with the refusal. */
export const runReaderRpc = async (
  call: FrontendRpcCall,
  ctx: { readonly view: ViewSpec; readonly card: CardView },
  signal?: AbortSignal,
): Promise<RpcAnswer> => {
  if (call.method === "previewAct")
    return { value: await previewAct(call, ctx.card, readerSnapshot(ctx.view, ctx.card).state) }
  if (call.method !== "command") throw new RpcRefused({ message: "unknown-method" })
  try {
    await turn.perform(call.command, signal)
  } catch (e) {
    const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined
    const message = e instanceof Error ? e.message : String(e)
    if (code !== "stale-revision") throw new RpcRefused({ message, ...(code !== undefined && { code }) })
    await wire.fetchNodes()
    flush()
    const at = registry.get(revision)
    throw new RpcRefused({
      message,
      code,
      ...(at !== null && { revision: at }),
      snapshot: readerSnapshot(ctx.view, ctx.card),
    })
  }
  flush()
  return { snapshot: readerSnapshot(ctx.view, ctx.card) }
}
