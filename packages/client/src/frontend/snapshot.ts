import {
  isViewInteractive,
  projectFrontendMedia,
  projectFrontendSnapshot,
  toStageHistory,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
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
import { composition, drafting, isOptimisticCheckout, log, path, registry, stage, working } from "../store.ts"
import { turn } from "../turn.ts"
import { currentThemeScheme } from "./tokens.ts"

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

const toSandboxMediaUrl = (url: string | undefined): string | undefined => {
  if (!url || typeof window === "undefined" || !window.location?.origin) return url
  if (url.startsWith("/")) return new URL(url, window.location.origin).href
  if (import.meta.env.DEV && url.startsWith("https://")) {
    const parsed = new URL(url)
    if (parsed.hostname === "tavern.example" || parsed.hostname.endsWith(".tavern.example")) {
      return `${window.location.origin}/__dev-media/${parsed.host}${parsed.pathname}${parsed.search}`
    }
  }
  return url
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
    const next = nodes()
    if (sid !== lastStory) {
      lastStory = sid
      committed = next
      return next
    }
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
    resolveTarget: (target) => toSandboxMediaUrl(resolveCatalogUrl(input.card.catalogs, target)),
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
      end: input.node.end,
    },
    names: namesOf(input.card),
    ...(input.history !== undefined ? { history: input.history } : {}),
    media,
    composer: input.composer,
    scheme: currentThemeScheme(),
  })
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
    await turn.logicAct(headId, call.type, call.payload, signal)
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
    status: { phase: registry.get(stage) ?? "idle", busy, streaming: registry.get(drafting) },
    composer: { text: comp.text, note: comp.note },
    ...(effectiveSurface(ctx.view) === "stage" ? { history: toStageHistory(freshPath) } : {}),
  })
}
