import { committedTurn, readerLine, type TurnMedia } from "@effect-tavern/runtime/src/frontend/history.ts"
import { inFlightDraft, isViewInteractive, snapshotAt } from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  CommittedTurnView,
  FrontendControlSignal,
  FrontendRpcCall,
  FrontendSnapshot,
  FrontendStatus,
  InFlightDraftView,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { resolveCatalogUrl } from "@effect-tavern/runtime/src/media.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { Schema } from "effect"
import { createMemo, flush } from "solid-js"
import { read } from "../bridge.ts"
import { compiledOf } from "../card-state.ts"
import { storyCard } from "../card-view.ts"
import { composition } from "../composition.ts"
import {
  draft,
  drafting,
  draftText,
  emptyStory,
  isOptimisticCheckout,
  log,
  revision,
  runNode,
  stage,
  storyPlan,
  working,
} from "../turn-state.ts"
import { childrenByParent, path, sameLine } from "../reading-line.ts"
import { registry } from "../atom.ts"
import { turn } from "../turn.ts"
import { runInFlight } from "../run-id.ts"
import { theme } from "../theme.ts"
import { req } from "../route.ts"
import * as wire from "../wire.ts"
import { RpcRefused, type RpcAnswer } from "@effect-tavern/runtime/src/frontend/host.ts"

// The wire history exposes IDs as plain numbers; keep the browser import type-only and validate before map lookup.
const nodeIdFromWire = Schema.Natural.pipe(Schema.brand("NodeId"))

const namesOf = (card: CardView): Readonly<Record<string, string>> =>
  card.layer?.names && typeof card.layer.names === "object" ? { ...card.layer.names } : {}

/** The opaque srcdoc sandbox has no base of its own: a host path (`/__media/<sha256>.<ext>`) becomes absolute against
 *  the page's href, never `location.origin`, which is "null" under the app's `mygo://localhost`. https stays as is. */
export const toAbsoluteMediaUrl = (url: string | undefined): string | undefined => {
  if (!url?.startsWith("/") || typeof window === "undefined") return url
  return new URL(url, window.location.href).href
}

/** The picture a view asks to see large: an item of a catalog of the card's, else one a companion made for a turn the
 *  view was given, named by who made it and its own id. None without an address. */
export const enlarged = (
  { media, turn: head, history = [] }: Pick<FrontendSnapshot, "media" | "turn" | "history">,
  catalog: string,
  item: string,
): { readonly src: string; readonly label: string } | undefined => {
  const hit =
    media.catalogs[catalog]?.[item] ??
    [head, ...history]
      .flatMap((shown) => shown?.illustrations ?? [])
      .find((ill) => ill.kind === "generated" && ill.agent === catalog && ill.itemId === item)
  return hit?.src === undefined ? undefined : { src: hit.src, label: hit.label }
}

/** Where a story's head views stand: the committed line, and how the last move of it came about. */
export interface Settled {
  readonly story: string
  readonly nodes: readonly Node[]
  /** The line stands as it stood while a checkout's guess waits for the server's word. */
  readonly held: boolean
  /** `checkout`: this move is a held checkout landing, the head on another version; anything else `update`. */
  readonly reason: "update" | "checkout"
}

/**
 * The line a story's head views stand on, one value per move. A node written pending is its run's, still in flight,
 * and a checkout's guess (turn.ts) is the client's alone: the views keep the line as it stood until the node lands or
 * the server's log replaces the guess. The move that releases a held checkout onto another head is the checkout, said
 * in the same value as the line it lands on, so no reader ever sees the one without the other.
 */
export const createSettled = (nodes: () => readonly Node[], storyId: () => string): (() => Settled) => {
  const l = read(log)
  return createMemo<Settled>(
    (prev) => {
      const story = storyId()
      const line = nodes()
      const pending = line.at(-1)?.proseStatus === "pending"
      const next = pending ? line.slice(0, -1) : line
      if (prev?.story !== story) return { story, nodes: next, held: false, reason: "update" }
      // the same value when nothing moved, the same line when its turns are the same: a log written for anything else
      // wakes no reader of it
      const at = (nodes: readonly Node[], held: boolean, reason: Settled["reason"]): Settled => {
        const kept = sameLine(prev.nodes, nodes) ? prev.nodes : nodes
        return kept === prev.nodes && held === prev.held && reason === prev.reason
          ? prev
          : { story, nodes: kept, held, reason }
      }
      if (pending) return at(prev.nodes, prev.held, "update")
      if (isOptimisticCheckout(l()) && prev.nodes.length > 0) return at(prev.nodes, true, "update")
      const moved = prev.held && next.at(-1)?.id !== prev.nodes.at(-1)?.id
      return at(next, false, moved ? "checkout" : "update")
    },
    { name: "createSettled" },
  )
}

/** The card's pictures as its views' turns and snapshots carry them: one per card, so a turn's entry stays the same. */
const turnMedias = new WeakMap<CardView, TurnMedia>()
const turnMedia = (card: CardView): TurnMedia => {
  let hit = turnMedias.get(card)
  if (!hit) {
    hit = {
      ...(card.catalogs && { catalogs: card.catalogs }),
      resolveTarget: (target) => toAbsoluteMediaUrl(resolveCatalogUrl(card.catalogs, target, card.assets)),
      address: toAbsoluteMediaUrl,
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
  const compiled = input.card.state ? compiledOf(input.card.state) : undefined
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
  return createMemo(
    () => {
      versions()
      const card = storyCard.current
      return readerLine(settled(), siblingsOf, card ? turnMedia(card) : undefined).line
    },
    { equals: (a, b) => a.length === b.length && a.every((turn, i) => turn === b[i]) },
  )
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
          a.state === b.state &&
          a.derived === b.derived &&
          a.events.length === b.events.length &&
          a.told.length === b.told.length),
    },
  )
}
export const createReaderDraftText = (): (() => string) => read(draftText)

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
  const named = registry.get(runInFlight)
  if (named === null || signal.runId !== named) return
  if (signal.action === "stop") return void turn.stop(named)
  const node = signal.nodeId ?? registry.get(runNode)
  if (node !== null) turn.skipStage(node, signal.stage)
}

/** The snapshot of a head view as the client holds the story now: what a call's answer carries. */
const readerSnapshot = (view: ViewSpec, card: CardView): FrontendSnapshot => {
  const { line } = readerLine(registry.get(path), siblingsOf, turnMedia(card))
  const nodes = registry.get(log).nodes
  const head = line.at(-1)
  const comp = registry.get(composition)
  const plan = storyPlan()
  return buildNodeSnapshot({
    view,
    card,
    node: head ? nodes.get(Schema.decodeUnknownSync(nodeIdFromWire)(head.id)) : undefined,
    line,
    latest: true,
    interactive: isViewInteractive(view, { head: true }),
    status: {
      phase: registry.get(stage) ?? "idle",
      busy: registry.get(working),
      streaming: registry.get(drafting),
      runId: registry.get(runInFlight),
      ...(plan && { plan }),
    },
    composer: { text: comp.text, note: comp.note },
  })
}

/** A head view's call: a command of the story's algebra run as the reader's own keys run it, or a read. A command
 *  refused as stale reads the story again and gives the view the snapshot of it with the refusal. */
export const runReaderRpc = async (
  call: FrontendRpcCall,
  ctx: { readonly view: ViewSpec; readonly card: CardView },
  signal?: AbortSignal,
): Promise<RpcAnswer> => {
  // a read of the story's own: its session runs the move on the head it stands at, nothing written
  if (call.method === "previewAct") {
    const { action, state, seed } = call
    const given = { ...(state !== undefined && { state }), ...(seed !== undefined && { seed }) }
    return { value: await req("POST /preview-act", { payload: { action, ...given }, signal }) }
  }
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
