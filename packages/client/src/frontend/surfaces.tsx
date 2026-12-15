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
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "../bridge.ts"
import { openLightbox } from "../lightbox.tsx"
import { composition, draft, drafting, stage, stories, updateComposition, working } from "../store.ts"
import { turn } from "../turn.ts"
import {
  getCachedViewHeight,
  mountFrontendHost,
  observeViewport,
  setCachedViewHeight,
  type FrontendHostSession,
} from "./host.ts"
import { currentThemeScheme, extractHostTokensCss, observeHostTheme } from "./tokens.ts"

/** Session-level escape hatch (FR-8 / DP-8): suspends all card frontend sandboxes and restores native reading UI. */
const [nativeViewOnly, setNativeViewOnly] = createSignal(false)
export { nativeViewOnly, setNativeViewOnly }
export const toggleNativeViewOnly = () => setNativeViewOnly((v) => !v)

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

const namesOf = (card: CardView): Readonly<Record<string, string>> => {
  const raw = card.layer?.names
  return raw && typeof raw === "object" ? raw : {}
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
  const derived = input.node.latestContext?.derived ?? {}
  const compiled = compiledStateFor(input.card)
  const meta = compiled ? fieldMeta(compiled, state) : {}
  const media = projectFrontendMedia({
    catalogs: input.card.catalogs,
    nodeMedia: input.node.media,
    resolveUrl: (catalog, item) =>
      resolveCatalogUrl(input.card.catalogs, {
        kind: "illustration",
        nodeId: input.node.id,
        catalog,
        item,
      }),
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
      events: [],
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
  readonly cacheKey?: string
  readonly onRpc?: (call: FrontendRpcCall) => Promise<FrontendSnapshot | undefined>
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
  head: Node | undefined,
): Promise<FrontendSnapshot | undefined> => {
  if (call.method === "send") {
    updateComposition({
      text: call.text,
      ...(call.note !== undefined ? { note: call.note } : {}),
    })
    turn.act()
    return undefined
  }
  if (call.method === "demand") {
    if (!head) throw new Error("no-head-node")
    turn.demand(head.id, call.theaterId)
    return undefined
  }
  if (call.method === "act") {
    if (!head) throw new Error("no-head-node")
    await turn.logicAct(head.id, call.type, call.payload)
    return undefined
  }
  return undefined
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

export const LatestViewSlot = (props: {
  readonly card: CardView | null | undefined
  readonly headNode: Node | undefined
  readonly turnNumber: number
  readonly onRpc?: (call: FrontendRpcCall) => Promise<FrontendSnapshot | undefined>
}) => {
  const phase = read(stage)
  const busy = read(working)
  const open = read(drafting)
  const d = read(draft)
  const comp = read(composition)
  const status = createMemo<FrontendStatus>(() => ({ phase: phase() ?? "idle", busy: busy(), streaming: open() }), {
    equals: (a, b) => a.phase === b.phase && a.busy === b.busy && a.streaming === b.streaming,
  })
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  let prevHead: Node | undefined
  const reason = createMemo<"update" | "checkout">(() => {
    const next = props.headNode
    const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
    prevHead = next
    return r
  })
  const views = createMemo(
    () => {
      if (nativeViewOnly() || !props.card?.views?.length || !props.headNode) return []
      return eligibleLatestViews(props.card.views, {
        theater: props.headNode.theater,
        applicableViews: props.headNode.applicableViews,
      })
    },
    { equals: sameViews },
  )
  const handleRpc = (call: FrontendRpcCall) => (props.onRpc ? props.onRpc(call) : runReaderRpc(call, props.headNode))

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
                composer: composer(),
              }),
            )
            const streaming = createMemo(() =>
              d()?.text !== undefined && props.headNode ? { prose: d()!.text, turnNumber: props.turnNumber + 1 } : null,
            )
            return (
              <FrontendSandbox
                view={view()}
                snapshot={snap()}
                snapshotReason={reason()}
                streamingProse={streaming()}
                status={status()}
                onRpc={handleRpc}
              />
            )
          }}
        </For>
      </div>
    </Show>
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
  readonly onRpc?: (call: FrontendRpcCall) => Promise<FrontendSnapshot | undefined>
}) => {
  const lib = read(stories)
  const storyKey = () => props.storyKey ?? String(lib()?.current ?? "story")
  const views = createMemo(
    () => {
      if (nativeViewOnly() || !props.card?.views?.length) return []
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
  readonly onRpc?: (call: FrontendRpcCall) => Promise<FrontendSnapshot | undefined>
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
