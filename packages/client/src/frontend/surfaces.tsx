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
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js"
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

/** What a view's document is written from (runtime assemble.ts): another one of these is another document. */
interface ViewSource {
  readonly view: Pick<ViewSpec, "id" | "html" | "css" | "script" | "consumes" | "history">
  /** `view.script` as the server compiled it, so it moves with it. */
  readonly compiledScript: string | undefined
}
const sameSource = (a: ViewSource, b: ViewSource) => JSON.stringify(a.view) === JSON.stringify(b.view)

/**
 * Sandboxed `<iframe>` host for a single `ViewSpec`.
 * The document is written when the view mounts and again only when its source changes, so it and its JS state survive
 * streaming, record settlement, and turn advancement with zero reloads (DP-2): all else reaches it by message.
 */
export const FrontendSandbox = (props: FrontendSandboxProps) => {
  let iframeEl: HTMLIFrameElement | undefined
  let session: FrontendHostSession | undefined
  /** The run in flight as it stands now, its text with it: what a snapshot sent carries. */
  const draftNow = (): InFlightDraftView | null =>
    untrack(() => (props.draft ? { ...props.draft, text: props.draftText ?? "" } : null))
  /** A snapshot as it is sent. The run, the status and the composer move without a new one (each has its effect below),
   *  so it carries them as they stand now. */
  const live = (snap: FrontendSnapshot): FrontendSnapshot =>
    untrack(() => ({
      ...snap,
      draft: draftNow(),
      status: props.status ?? snap.status,
      composer: props.composer ?? snap.composer,
    }))

  const mountHost = (
    el: HTMLIFrameElement,
    { view, compiledScript }: ViewSource,
    given: FrontendSnapshot,
  ): FrontendHostSession => {
    const snap = live(given)
    const host = mountFrontendHost(el, {
      viewId: view.id,
      initialSnapshot: snap,
      ...(view.history !== undefined && { history: view.history }),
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
    const rawScript = view.script
    if (compiledScript !== undefined || !rawScript) {
      el.srcdoc = assembleFrontendDocument({
        view,
        compiledScript,
        snapshot: snap,
        // the page's address, not its origin: the app's mygo://localhost has origin "null", and only the address names
        // the scheme its /__media files come from
        mediaOrigin,
      })
    } else {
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

  const source = createMemo<ViewSource>(
    () => {
      const { id, html, css, script, consumes, history } = props.view
      return {
        view: { id, html, css, script, consumes: consumes && [...consumes], history },
        compiledScript: props.compiledScript,
      }
    },
    { equals: sameSource },
  )
  // the source, the snapshot and the run in flight go as one: a new document is written with the snapshot that came
  // with it, and a turn that lands and the draft that wrote it reach the view in the same frame, the turn first. The
  // reason is the move's that brought the snapshot, told with it and never alone.
  createEffect(
    () => ({
      source: source(),
      snap: props.snapshot,
      reason: props.snapshotReason ?? "update",
      draft: props.draft,
    }),
    (next, prev) => {
      if (!iframeEl) return
      if (!session || next.source !== prev?.source) {
        session?.close()
        session = mountHost(iframeEl, next.source, next.snap)
        return
      }
      if (next.snap !== prev.snap) session.pushSnapshot(next.reason, live(next.snap))
      if (next.draft !== prev.draft) session.pushDraft(draftNow())
    },
  )
  onCleanup(() => {
    session?.close()
    session = undefined
  })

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
