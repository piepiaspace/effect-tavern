import { buildFrontendDocument } from "@effect-tavern/runtime/src/frontend/document.ts"
import {
  eligibleLatestViews,
  eligibleNodeViews,
  eligibleStreamViews,
  isViewInteractive,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  FrontendControlSignal,
  FrontendDiagnostic,
  FrontendRpcCall,
  FrontendSnapshot,
  FrontendStatus,
  InFlightDraftView,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import {
  effectiveSurface,
  resolveFrame,
  type ResolvedFrame,
  type ViewSpec,
} from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { JSX } from "@solidjs/web"
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js"
import { read } from "../bridge.ts"
import { openLightbox } from "../lightbox.tsx"
import { composition, updateComposition } from "../composition.ts"
import { registry } from "../atom.ts"
import { stories } from "../library.ts"
import { mountFrontendHost, observeViewport, type FrontendHostSession, type RpcAnswer } from "./host.ts"
import {
  buildNodeSnapshot,
  createReaderDraft,
  createReaderDraftText,
  createReaderLine,
  createReaderStatus,
  createSettledNodes,
  floorOf,
  runReaderControl,
  runReaderRpc,
} from "./snapshot.ts"
import { checkoutTarget, log } from "../turn-state.ts"

export {
  buildNodeSnapshot,
  createReaderDraft,
  createReaderDraftText,
  createReaderLine,
  createReaderStatus,
  createSettledNodes,
  runReaderRpc,
} from "./snapshot.ts"

/** A view's call, as a sandbox hands it on. */
export type ViewRpc = (call: FrontendRpcCall, signal: AbortSignal) => Promise<RpcAnswer>

export interface FrontendSandboxProps {
  readonly view: ViewSpec
  readonly snapshot: FrontendSnapshot
  readonly snapshotReason?: "init" | "update" | "checkout"
  /** The run in flight writing the next turn (a head view's; none for an earlier turn's), its text apart. */
  readonly draft?: InFlightDraftView | null
  readonly draftText?: string
  readonly status?: FrontendStatus
  readonly composer?: { readonly text: string; readonly note: string }
  /** A control signal from the view; the reader's Stop and skip key when none is given. */
  readonly onControl?: (signal: FrontendControlSignal) => void
  readonly onRpc?: ViewRpc
  readonly onDiagnostic?: (diagnostic: FrontendDiagnostic) => void
  readonly onFill?: (payload: { readonly text?: string; readonly note?: string }) => void
}

/** A view's box as its resolved frame declares it, nothing measured: an inline box's height (or aspect of the column's
 *  width), a dock's share of its slot; a stage fills what it is given. The frame inside is always 100% × 100% of it. */
const frameBox = (frame: ResolvedFrame): JSX.CSSProperties | undefined => {
  if (frame.surface === "stage") return undefined
  if (frame.surface === "dock") return { "flex-grow": String(frame.weight) }
  return "aspect" in frame ? { "aspect-ratio": String(frame.aspect) } : { height: `${frame.height}px` }
}

/**
 * Sandboxed `<iframe>` host for a single `ViewSpec`.
 * Never sets `srcdoc` reactively after mount so the `iframe` document and its JS state survive
 * streaming, record settlement, and turn advancement with zero reloads (DP-2).
 */
export const FrontendSandbox = (props: FrontendSandboxProps) => {
  let iframeEl: HTMLIFrameElement | undefined
  let session: FrontendHostSession | undefined
  /** The run in flight as it stands now, its text with it: what a snapshot sent carries. */
  const draftNow = (): InFlightDraftView | null =>
    untrack(() => (props.draft ? { ...props.draft, text: props.draftText ?? "" } : null))
  const withDraft = (snap: FrontendSnapshot): FrontendSnapshot => ({ ...snap, draft: draftNow() })

  const mountHost = (el: HTMLIFrameElement, given: FrontendSnapshot): FrontendHostSession => {
    const snap = withDraft(given)
    const host = mountFrontendHost(el, {
      viewId: props.view.id,
      initialSnapshot: snap,
      ...(props.view.history !== undefined && { history: props.view.history }),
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
      // the page's address, not its origin: the app's mygo://localhost has origin "null", and only the address names
      // the scheme its /__media files come from
      mediaOrigin: typeof window !== "undefined" ? window.location.href : undefined,
    })
    return host
  }

  onSettled(() => {
    if (!iframeEl) return
    session = mountHost(iframeEl, props.snapshot)
    return () => {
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
      session.pushSnapshot(reason, withDraft(snap))
    },
    { defer: true },
  )

  createEffect(
    () => props.draft,
    () => session?.pushDraft(draftNow()),
    { defer: true },
  )

  createEffect(
    () => props.draftText,
    (text) => {
      const d = untrack(() => props.draft)
      if (session && d && text !== undefined) session.pushDraftText(d.runId, text)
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
      data-surface={effectiveSurface(props.view)}
      data-replaces={props.view.replaces}
      data-view-id={props.view.id}
      style={props.view.replaces === "stream" ? undefined : frameBox(resolveFrame(props.view))}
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

/** The card's single persistent view of the whole reading stream, including its live draft. */
export const StreamViewSlot = (props: {
  readonly card: CardView | null | undefined
  readonly nodes: readonly Node[]
}) => {
  const inFlight = createReaderDraft()
  const draftText = createReaderDraftText()
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  const settled = createSettledNodes(() => props.nodes, storyId)
  const headNode = () => settled().at(-1)
  const line = createReaderLine(settled)
  const status = createReaderStatus()
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const views = createMemo(
    () =>
      eligibleStreamViews(props.card?.views, {
        theater: headNode()?.theater ?? {},
        applicableViews: headNode()?.applicableViews,
      }),
    { equals: sameViews },
  )

  return (
    <For each={[storyId()]} keyed={(id) => id}>
      {() => {
        let prevHead: Node | undefined
        const reason = createMemo<"update" | "checkout">(() => {
          const next = headNode()
          const r = isCheckoutTransition(prevHead, next)
          prevHead = next
          return r ? "checkout" : "update"
        })
        return (
          <Show when={views().length && props.card}>
            <div class="frontend-stream-slot" data-slot="stream-view">
              <For each={views()} keyed={(v) => v.id}>
                {(view) => {
                  const snap = createMemo(() => {
                    const c = registry.get(composition)
                    const node = headNode()
                    return buildNodeSnapshot({
                      view: view(),
                      card: props.card!,
                      node,
                      line: line(),
                      latest: true,
                      interactive: isViewInteractive(view(), { head: true, busy: status().busy }),
                      status: status(),
                      composer: { text: c.text, note: c.note },
                    })
                  })
                  const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                    runReaderRpc(call, { view: view(), card: props.card! }, signal)
                  return (
                    <FrontendSandbox
                      view={view()}
                      snapshot={snap()}
                      snapshotReason={reason()}
                      draft={inFlight()}
                      draftText={draftText()}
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
 * Stable tail slot for `surface: "inline", residency: "latest"` views.
 * Mounted directly in `<main>` after `<For>` and `<Draft>` so `iframe` instances are NEVER reparented
 * across streaming, record settlement, or new turns (FR-2 / DP-2).
 */
export const sameViews = (a: readonly ViewSpec[], b: readonly ViewSpec[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])

export const isCheckoutTransition = (prev: Node | undefined, next: Node | undefined): boolean =>
  Boolean(prev && next && next.id !== prev.id && checkoutTarget() === next.id)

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
  readonly onRpc?: ViewRpc
}) => {
  const inFlight = createReaderDraft()
  const draftText = createReaderDraftText()
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  const settled = createSettledNodes(() => props.nodes, storyId)
  const headNode = () => settled().at(-1)
  const line = createReaderLine(settled)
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
                      line: line(),
                      latest: true,
                      interactive: isViewInteractive(view(), { head: true, busy: status().busy }),
                      status: status(),
                      composer: { text: c.text, note: c.note },
                    })
                  })
                  const handleRpc = (call: FrontendRpcCall, signal: AbortSignal) =>
                    props.onRpc
                      ? props.onRpc(call, signal)
                      : runReaderRpc(call, { view: view(), card: props.card! }, signal)
                  return (
                    <FrontendSandbox
                      view={view()}
                      snapshot={snap()}
                      snapshotReason={reason()}
                      draft={inFlight()}
                      draftText={draftText()}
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
 * Viewport-virtualized slots for per-turn (`turn` / `past`) inline views inside a turn `<section>`: one shared
 * `IntersectionObserver` mounts a frame near the viewport only, and an unmounted slot keeps the view's declared box, so
 * nothing moves as a frame comes or goes.
 */
export const NodeViewSlots = (props: {
  readonly card: CardView | null | undefined
  readonly node: Node
  readonly head: boolean
  readonly onRpc?: ViewRpc
}) => {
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
  readonly onRpc?: ViewRpc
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
      number: floorOf(registry.get(log).nodes, props.node.id),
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
      style={frameBox(resolveFrame(props.view))}
    >
      <Show when={inView()}>
        <FrontendSandbox view={props.view} snapshot={snap()} onRpc={props.onRpc} />
      </Show>
    </div>
  )
}
