import { buildFrontendDocument } from "@effect-tavern/runtime/src/frontend/document.ts"
import {
  eligibleLatestViews,
  eligibleNodeViews,
  projectFrontendMedia,
  projectFrontendSnapshot,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  FrontendDiagnostic,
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
import { createEffect, createMemo, createSignal, flush, For, onSettled, Show } from "solid-js"
import { read } from "../bridge.ts"
import { openLightbox } from "../lightbox.tsx"
import { composition, draft, drafting, log, registry, stage, stories, updateComposition, working } from "../store.ts"
import { turn } from "../turn.ts"
import {
  getCachedViewHeight,
  mountFrontendHost,
  observeViewport,
  setCachedViewHeight,
  type FrontendHostSession,
} from "./host.ts"
import { currentThemeScheme, extractHostTokensCss, observeHostTheme } from "./tokens.ts"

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
const toAbsoluteUrl = (url: string | undefined): string | undefined =>
  url?.startsWith("/") && typeof window !== "undefined" && window.location?.origin
    ? new URL(url, window.location.origin).href
    : url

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
    resolveTarget: (target) => toAbsoluteUrl(resolveCatalogUrl(input.card.catalogs, target)),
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

export interface FrontendSandboxProps {
  readonly view: ViewSpec
  readonly snapshot: FrontendSnapshot
  readonly snapshotReason?: "init" | "update" | "checkout"
  readonly streamingProse?: { readonly prose: string; readonly turnNumber: number } | null
  readonly status?: FrontendStatus
  readonly composer?: { readonly text: string; readonly note: string }
  readonly cacheKey?: string
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
  readonly onDiagnostic?: (diagnostic: FrontendDiagnostic) => void
  readonly onFill?: (payload: { readonly text?: string; readonly note?: string }) => void
}

/**
 * Sandboxed `<iframe>` host for a single `ViewSpec`.
 * Never sets `srcdoc` reactively after mount so the `iframe` document and its JS state survive
 * streaming, record settlement, and turn advancement with zero reloads (DP-2).
 */
export const FrontendSandbox = (props: FrontendSandboxProps) => {
  const surface = () => effectiveSurface(props.view)
  const initialHeight = () => (props.cacheKey ? (getCachedViewHeight(props.cacheKey) ?? 64) : 64)
  const [height, setHeight] = createSignal(initialHeight())
  let iframeEl: HTMLIFrameElement | undefined
  let session: FrontendHostSession | undefined
  let lastProse = ""

  onSettled(() => {
    if (!iframeEl) return
    const snap = props.snapshot
    lastProse = snap.turn.prose
    const tokensCss = extractHostTokensCss()
    const host = mountFrontendHost(iframeEl, {
      viewId: props.view.id,
      initialSnapshot: snap,
      onHeight: (h) => {
        if (surface() !== "inline") return
        setHeight(h)
        if (props.cacheKey) setCachedViewHeight(props.cacheKey, h)
      },
      onFill: (payload) => {
        if (props.onFill) {
          props.onFill(payload)
        } else {
          updateComposition({
            ...(payload.text !== undefined ? { text: payload.text } : {}),
            ...(payload.note !== undefined ? { note: payload.note } : {}),
          })
        }
      },
      onLightbox: (catalog, item) => {
        const hit = props.snapshot.media.catalogs[catalog]?.[item]
        if (hit?.src) openLightbox({ src: hit.src, label: hit.label })
      },
      onRpc: props.onRpc,
      onDiagnostic: props.onDiagnostic,
    })
    session = host
    iframeEl.srcdoc = buildFrontendDocument({ view: props.view, snapshot: snap, tokensCss })
    const stopTheme = observeHostTheme((scheme, css) => host.pushTheme(scheme, css))
    return () => {
      stopTheme()
      host.close()
      session = undefined
    }
  })

  const sourceKey = () => `${props.view.html}\0${props.view.css ?? ""}\0${props.view.script ?? ""}`
  createEffect(
    () => sourceKey(),
    () => {
      if (!iframeEl || !session) return
      const snap = props.snapshot
      lastProse = snap.turn.prose
      session.close()
      const tokensCss = extractHostTokensCss()
      const host = mountFrontendHost(iframeEl, {
        viewId: props.view.id,
        initialSnapshot: snap,
        onHeight: (h) => {
          if (surface() !== "inline") return
          setHeight(h)
          if (props.cacheKey) setCachedViewHeight(props.cacheKey, h)
        },
        onFill: (payload) => {
          if (props.onFill) {
            props.onFill(payload)
          } else {
            updateComposition({
              ...(payload.text !== undefined ? { text: payload.text } : {}),
              ...(payload.note !== undefined ? { note: payload.note } : {}),
            })
          }
        },
        onLightbox: (catalog, item) => {
          const hit = props.snapshot.media.catalogs[catalog]?.[item]
          if (hit?.src) openLightbox({ src: hit.src, label: hit.label })
        },
        onRpc: props.onRpc,
        onDiagnostic: props.onDiagnostic,
      })
      session = host
      iframeEl.srcdoc = buildFrontendDocument({ view: props.view, snapshot: snap, tokensCss })
    },
    { defer: true },
  )

  createEffect(
    () => ({ snap: props.snapshot, reason: props.snapshotReason ?? "update" }),
    ({ snap, reason }) => {
      if (!session) return
      lastProse = snap.turn.prose
      session.pushSnapshot(reason, snap)
    },
    { defer: true },
  )

  createEffect(
    () => props.streamingProse,
    (stream) => {
      if (!session || !stream) return
      const delta = stream.prose.startsWith(lastProse) ? stream.prose.slice(lastProse.length) : stream.prose
      lastProse = stream.prose
      if (delta.length > 0) session.pushProseDelta(delta, stream.prose, stream.turnNumber)
    },
    { defer: true },
  )

  createEffect(
    () => props.status,
    (next) => {
      if (!session || !next) return
      session.pushStatus(next)
    },
    { defer: true },
  )

  createEffect(
    () => props.composer,
    (next) => {
      if (!session || !next) return
      session.pushComposer(next.text, next.note)
    },
    { defer: true },
  )

  return (
    <div
      class="frontend-sandbox"
      data-surface={surface()}
      data-view-id={props.view.id}
      style={surface() === "inline" ? { height: `${height()}px` } : undefined}
    >
      <iframe
        ref={(el) => (iframeEl = el)}
        sandbox="allow-scripts"
        title={props.view.label ?? props.view.id}
        class="frontend-frame"
      />
    </div>
  )
}

export const runReaderRpc = async (
  call: FrontendRpcCall,
  ctx: {
    readonly view: ViewSpec
    readonly card: CardView
    readonly head: Node | undefined
    readonly turnNumber: number
    readonly history?: () => readonly StageTurnEntry[]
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
    if (!ctx.head) throw new Error("no-head-node")
    await turn.demandAsync(ctx.head.id, call.theaterId, signal)
  } else if (call.method === "act") {
    if (!ctx.head) throw new Error("no-head-node")
    await turn.logicAct(ctx.head.id, call.type, call.payload, signal)
  }
  flush()
  const curLog = registry.get(log)
  const freshHead = curLog.head !== null ? curLog.nodes.get(curLog.head) : ctx.head
  if (!freshHead) return undefined
  return buildNodeSnapshot({
    view: ctx.view,
    card: ctx.card,
    node: freshHead,
    turnNumber: ctx.turnNumber,
    latest: true,
    interactive: !registry.get(working),
    status: { phase: registry.get(stage) ?? "idle", busy: registry.get(working), streaming: registry.get(drafting) },
    ...(ctx.history ? { history: ctx.history() } : {}),
  })
}

/**
 * Stable tail slot for `surface: "inline", residency: "latest"` views.
 * Mounted directly in `<main>` after `<For>` and `<Draft>` so `iframe` instances are NEVER reparented
 * across streaming, record settlement, or new turns (FR-2 / DP-2).
 */
export const sameViews = (a: readonly ViewSpec[], b: readonly ViewSpec[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])

export const isCheckoutTransition = (prev: Node | undefined, next: Node | undefined): boolean =>
  Boolean(prev && next && next.id !== prev.id && next.parent !== prev.id)

export const hasLatestViews = (card: CardView | null | undefined, headNode: Node | undefined): boolean =>
  Boolean(
    card?.views?.length &&
    headNode &&
    eligibleLatestViews(card.views, {
      theater: headNode.theater,
      applicableViews: headNode.applicableViews,
    }).length,
  )

export const LatestViewSlot = (props: {
  readonly card: CardView | null | undefined
  readonly headNode: Node | undefined
  readonly turnNumber: number
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
}) => {
  const phase = read(stage)
  const busy = read(working)
  const open = read(drafting)
  const d = read(draft)
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  const status = createMemo<FrontendStatus>(() => ({ phase: phase() ?? "idle", busy: busy(), streaming: open() }), {
    equals: (a, b) => a.phase === b.phase && a.busy === b.busy && a.streaming === b.streaming,
  })
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const views = createMemo(
    () => {
      if (!props.card?.views?.length || !props.headNode) return []
      return eligibleLatestViews(props.card.views, {
        theater: props.headNode.theater,
        applicableViews: props.headNode.applicableViews,
      })
    },
    { equals: sameViews },
  )

  return (
    <For each={[storyId()]} keyed={(id) => id}>
      {() => {
        let prevHead: Node | undefined
        const reason = createMemo<"update" | "checkout">(() => {
          const next = props.headNode
          const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
          prevHead = next
          return r
        })
        return (
          <Show when={views().length && props.card && props.headNode}>
            <div class="frontend-latest-slot" data-slot="latest-views">
              <For each={views()} keyed={(v) => v.id}>
                {(view) => {
                  const snap = createMemo(() =>
                    buildNodeSnapshot({
                      view: view(),
                      card: props.card!,
                      node: props.headNode!,
                      turnNumber: props.turnNumber,
                      latest: true,
                      interactive: !status().busy,
                      status: status(),
                    }),
                  )
                  const streaming = createMemo(() =>
                    d()?.text !== undefined && props.headNode
                      ? { prose: d()!.text, turnNumber: props.turnNumber + 1 }
                      : null,
                  )
                  const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                    props.onRpc
                      ? props.onRpc(call, signal)
                      : runReaderRpc(
                          call,
                          { view: view(), card: props.card!, head: props.headNode, turnNumber: props.turnNumber },
                          signal,
                        )
                  return (
                    <FrontendSandbox
                      view={view()}
                      snapshot={snap()}
                      snapshotReason={reason()}
                      streamingProse={streaming()}
                      status={status()}
                      composer={composer()}
                      onRpc={handleRpc}
                    />
                  )
                }}
              </For>
            </div>
          </Show>
        )
      }}
    </For>
  )
}

/**
 * Viewport-virtualized slots for per-turn (`turn` / `past`) inline views inside a turn `<section>`.
 * Uses the single shared `IntersectionObserver` + height cache so long stories scroll at 60fps (FR-5 / DP-5).
 */
export const NodeViewSlots = (props: {
  readonly card: CardView | null | undefined
  readonly node: Node
  readonly head: boolean
  readonly storyKey?: string
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
}) => {
  const lib = read(stories)
  const storyKey = () => props.storyKey ?? String(lib()?.current ?? "story")
  const views = createMemo(
    () => {
      if (!props.card?.views?.length) return []
      return eligibleNodeViews(props.card.views, {
        head: props.head,
        theater: props.node.theater,
        applicableViews: props.node.applicableViews,
      })
    },
    { equals: sameViews },
  )

  return (
    <Show when={views().length && props.card}>
      <For each={views()} keyed={(v) => v.id}>
        {(view) => (
          <VirtualizedNodeView
            view={view()}
            card={props.card!}
            node={props.node}
            head={props.head}
            cacheKey={`${storyKey()}:${props.node.id}:${view().id}`}
            onRpc={props.onRpc}
          />
        )}
      </For>
    </Show>
  )
}

const VirtualizedNodeView = (props: {
  readonly view: ViewSpec
  readonly card: CardView
  readonly node: Node
  readonly head: boolean
  readonly cacheKey: string
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
}) => {
  const [inView, setInView] = createSignal(() => props.head)
  let wrapper: HTMLDivElement | undefined

  onSettled(() => {
    if (!wrapper) return
    return observeViewport(wrapper, (visible) => setInView(visible))
  })

  const snap = createMemo(() =>
    buildNodeSnapshot({
      view: props.view,
      card: props.card,
      node: props.node,
      latest: props.head,
      interactive: false,
      status: { phase: "idle", busy: false, streaming: false },
    }),
  )

  return (
    <div
      ref={(el) => (wrapper = el)}
      class="frontend-node-slot"
      data-view-id={props.view.id}
      style={!inView() ? { height: `${getCachedViewHeight(props.cacheKey) ?? 64}px` } : undefined}
    >
      <Show when={inView()}>
        <FrontendSandbox view={props.view} snapshot={snap()} cacheKey={props.cacheKey} onRpc={props.onRpc} />
      </Show>
    </div>
  )
}
