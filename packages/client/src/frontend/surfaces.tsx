import { buildFrontendDocument } from "@effect-tavern/runtime/src/frontend/document.ts"
import {
  eligibleLatestViews,
  eligibleNodeViews,
  isViewInteractive,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  FrontendControlSignal,
  FrontendDiagnostic,
  FrontendRpcCall,
  FrontendSnapshot,
  FrontendStatus,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { effectiveSurface, effectiveWeight, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "../bridge.ts"
import { openLightbox } from "../lightbox.tsx"
import { composition, draft, registry, stories, updateComposition } from "../store.ts"
import {
  getCachedViewHeight,
  mountFrontendHost,
  observeViewport,
  observeWidth,
  readerAnchor,
  setCachedViewHeight,
  type FrontendHostSession,
} from "./host.ts"
import {
  buildNodeSnapshot,
  createReaderStatus,
  createSettledNodes,
  runReaderControl,
  runReaderRpc,
} from "./snapshot.ts"
import { extractHostTokensCss, observeHostTheme } from "./tokens.ts"

export { buildNodeSnapshot, createReaderStatus, createSettledNodes, runReaderRpc } from "./snapshot.ts"

export interface FrontendSandboxProps {
  readonly view: ViewSpec
  readonly snapshot: FrontendSnapshot
  readonly snapshotReason?: "init" | "update" | "checkout"
  readonly streamingProse?: { readonly prose: string; readonly turnNumber: number } | null
  readonly status?: FrontendStatus
  readonly composer?: { readonly text: string; readonly note: string }
  /** An inline frame's height before it first measures (a historical slot's cached one). */
  readonly initialHeight?: number
  /** An inline frame measured its content, at the frame's width. */
  readonly onMeasure?: (height: number, width: number) => void
  /** A control signal from the view; the reader's Stop and skip key when none is given. */
  readonly onControl?: (signal: FrontendControlSignal) => void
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
  const [height, setHeight] = createSignal(() => props.initialHeight ?? 64)
  let sandboxEl: HTMLDivElement | undefined
  let iframeEl: HTMLIFrameElement | undefined
  let session: FrontendHostSession | undefined
  let lastProse = ""

  const mountHost = (el: HTMLIFrameElement, snap: FrontendSnapshot): FrontendHostSession => {
    lastProse = snap.turn.prose
    const tokensCss = extractHostTokensCss()
    const host = mountFrontendHost(el, {
      viewId: props.view.id,
      initialSnapshot: snap,
      onSize: ({ height: h, width, anchorOffsetTop }) => {
        if (surface() !== "inline") return
        if (anchorOffsetTop !== undefined && sandboxEl) readerAnchor.hold(sandboxEl, anchorOffsetTop)
        setHeight(h)
        props.onMeasure?.(h, width)
      },
      onControl: (signal) => (props.onControl ?? runReaderControl)(signal),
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
    el.srcdoc = buildFrontendDocument({
      view: props.view,
      snapshot: snap,
      tokensCss,
      // the page's address, not its origin: the app's mygo://localhost has origin "null", and only the address names
      // the scheme its /__media files come from
      mediaOrigin: typeof window !== "undefined" ? window.location.href : undefined,
    })
    return host
  }

  onSettled(() => {
    if (!iframeEl) return
    session = mountHost(iframeEl, props.snapshot)
    const stopTheme = observeHostTheme((scheme, css) => session?.pushTheme(scheme, css))
    return () => {
      stopTheme()
      session?.close()
      session = undefined
    }
  })

  const sourceKey = () => `${props.view.html}\0${props.view.css ?? ""}\0${props.view.script ?? ""}`
  createEffect(
    () => sourceKey(),
    () => {
      if (!iframeEl || !session) return
      session.close()
      session = mountHost(iframeEl, props.snapshot)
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
      ref={(el) => (sandboxEl = el)}
      class="frontend-sandbox"
      data-surface={surface()}
      data-view-id={props.view.id}
      style={
        surface() === "inline"
          ? { height: `${height()}px` }
          : surface() === "dock"
            ? { "flex-grow": String(effectiveWeight(props.view)) }
            : undefined
      }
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
  readonly nodes: readonly Node[]
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
}) => {
  const d = read(draft)
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  const settled = createSettledNodes(
    () => props.card,
    () => props.nodes,
    storyId,
  )
  const headNode = () => settled().at(-1)
  const turnNumber = () => settled().length
  const status = createReaderStatus()
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const views = createMemo(
    () => {
      const head = headNode()
      if (!props.card?.views?.length || !head) return []
      return eligibleLatestViews(props.card.views, {
        theater: head.theater,
        applicableViews: head.applicableViews,
      })
    },
    { equals: sameViews },
  )

  return (
    <For each={[storyId()]} keyed={(id) => id}>
      {() => {
        let prevHead: Node | undefined
        const reason = createMemo<"update" | "checkout">(() => {
          const next = headNode()
          const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
          prevHead = next
          return r
        })
        return (
          <Show when={views().length && props.card && headNode()}>
            <div class="frontend-latest-slot" data-slot="latest-views">
              <For each={views()} keyed={(v) => v.id}>
                {(view) => {
                  const snap = createMemo(() => {
                    const c = registry.get(composition)
                    return buildNodeSnapshot({
                      view: view(),
                      card: props.card!,
                      node: headNode()!,
                      turnNumber: turnNumber(),
                      latest: true,
                      interactive: isViewInteractive(view(), { head: true, busy: status().busy }),
                      status: status(),
                      composer: { text: c.text, note: c.note },
                    })
                  })
                  const streaming = createMemo(() =>
                    d()?.text !== undefined && headNode() ? { prose: d()!.text, turnNumber: turnNumber() + 1 } : null,
                  )
                  const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                    props.onRpc
                      ? props.onRpc(call, signal)
                      : runReaderRpc(call, { view: view(), card: props.card! }, signal)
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
  const [width, setWidth] = createSignal(0)
  let wrapper: HTMLDivElement | undefined

  onSettled(() => {
    if (!wrapper) return
    const stopViewport = observeViewport(wrapper, (visible) => setInView(visible))
    const stopWidth = observeWidth(wrapper, setWidth)
    return () => {
      stopViewport()
      stopWidth()
    }
  })
  const cachedHeight = () => getCachedViewHeight(props.cacheKey, width())

  const snap = createMemo(() =>
    buildNodeSnapshot({
      view: props.view,
      card: props.card,
      node: props.node,
      latest: props.head,
      interactive: isViewInteractive(props.view, { head: props.head }),
      status: { phase: "idle", busy: false, streaming: false, runId: null },
    }),
  )

  return (
    <div
      ref={(el) => (wrapper = el)}
      class="frontend-node-slot"
      data-view-id={props.view.id}
      style={!inView() ? { height: `${cachedHeight() ?? 64}px` } : undefined}
    >
      <Show when={inView()}>
        <FrontendSandbox
          view={props.view}
          snapshot={snap()}
          initialHeight={cachedHeight()}
          onMeasure={(height, measuredAt) => setCachedViewHeight(props.cacheKey, measuredAt, height)}
          onRpc={props.onRpc}
        />
      </Show>
    </div>
  )
}
