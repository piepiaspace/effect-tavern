import { assembleFrontendDocument } from "@effect-tavern/runtime/src/frontend/assemble.ts"
import { eligibleNodeViews, isViewInteractive } from "@effect-tavern/runtime/src/frontend/project.ts"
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
import { openLightbox } from "../lightbox.tsx"
import { updateComposition } from "../composition.ts"
import { registry } from "../atom.ts"
import {
  mountFrontendHost,
  type FrontendHostSession,
  type RpcAnswer,
} from "@effect-tavern/runtime/src/frontend/host.ts"
import { observeViewport } from "./viewport.ts"
import { buildNodeSnapshot, floorOf, runReaderControl } from "./snapshot.ts"
import { log } from "../turn-state.ts"

/** A view's call, as a sandbox hands it on. */
export type ViewRpc = (call: FrontendRpcCall, signal: AbortSignal) => Promise<RpcAnswer>

export interface FrontendSandboxProps {
  readonly view: ViewSpec
  readonly compiledScript?: string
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
  if (frame.surface === "stage" || frame.surface === "stream") return undefined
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
    const mediaOrigin = typeof window !== "undefined" ? window.location.href : undefined
    const rawScript = props.view.script
    if (props.compiledScript !== undefined || !rawScript) {
      el.srcdoc = assembleFrontendDocument({
        view: props.view,
        compiledScript: props.compiledScript,
        snapshot: snap,
        // the page's address, not its origin: the app's mygo://localhost has origin "null", and only the address names
        // the scheme its /__media files come from
        mediaOrigin,
      })
    } else {
      const view = props.view
      const fail = (cause: unknown) => {
        if (session !== host) return
        props.onDiagnostic?.({
          kind: "runtime-error",
          viewId: view.id,
          message: cause instanceof Error ? cause.message : String(cause),
        })
      }
      void import("@effect-tavern/runtime/src/frontend/transpile.ts").then(({ transpileViewScript }) => {
        if (session !== host) return
        try {
          el.srcdoc = assembleFrontendDocument({
            view,
            compiledScript: transpileViewScript(rawScript),
            snapshot: snap,
            mediaOrigin,
          })
        } catch (cause) {
          fail(cause)
        }
      }, fail)
    }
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

  // the snapshot and the run in flight go as one: a turn that lands and the draft that wrote it reach the view in the
  // same frame, the turn first. The reason is the move's that brought the snapshot, told with it and never alone.
  createEffect(
    () => ({ snap: props.snapshot, reason: props.snapshotReason ?? "update", draft: props.draft }),
    (next, prev) => {
      if (!session) return
      if (next.snap !== prev?.snap) session.pushSnapshot(next.reason, withDraft(next.snap))
      if (next.draft !== prev?.draft) session.pushDraft(draftNow())
    },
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
      data-view-id={props.view.id}
      style={frameBox(resolveFrame(props.view))}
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

export const sameViews = (a: readonly ViewSpec[], b: readonly ViewSpec[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])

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
        <FrontendSandbox
          view={props.view}
          compiledScript={props.card.compiledViewScripts?.[props.view.id]}
          snapshot={snap()}
          onRpc={props.onRpc}
        />
      </Show>
    </div>
  )
}
