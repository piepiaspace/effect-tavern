import { assembleFrontendDocument, frontendCsp } from "@effect-tavern/runtime/src/frontend/assemble.ts"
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
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { openLightbox } from "../lightbox.tsx"
import { updateComposition } from "../composition.ts"
import { registry } from "../atom.ts"
import {
  mountFrontendHost,
  type FrontendHostSession,
  type RpcAnswer,
} from "@effect-tavern/runtime/src/frontend/host.ts"
import { clearFaults, reportFault } from "./faults.ts"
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
  /** What the view failed at; the reader's own list (faults.ts) when none is given. */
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
  readonly csp: string
  readonly compiledScript: string | undefined
}
const sameSource = (a: ViewSource, b: ViewSource) =>
  a.compiledScript === b.compiledScript && a.csp === b.csp && JSON.stringify(a.view) === JSON.stringify(b.view)

/**
 * Sandboxed `<iframe>` host for a single `ViewSpec`.
 * The document is written when the view mounts and again only when its source changes, so it and its JS state survive
 * streaming, record settlement, and turn advancement with zero reloads (DP-2): all else reaches it by message.
 */
export const FrontendSandbox = (props: FrontendSandboxProps) => {
  let iframeEl: HTMLIFrameElement | undefined
  let session: FrontendHostSession | undefined
  const frame = Symbol("view")
  const report = (d: FrontendDiagnostic) =>
    props.onDiagnostic ? props.onDiagnostic(d) : reportFault(frame, props.view.label ?? props.view.id, d)
  // The app's mygo://localhost has origin "null", so use the URL to retain the media scheme.
  const mediaOrigin = typeof window !== "undefined" ? window.location.href : undefined
  const mountHost = (
    el: HTMLIFrameElement,
    { view, compiledScript }: ViewSource,
    snap: FrontendSnapshot,
    onRpc: FrontendSandboxProps["onRpc"],
  ): FrontendHostSession => {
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
      onRpc,
      onDiagnostic: report,
    })
    const rawScript = view.script
    if (compiledScript !== undefined || !rawScript) {
      el.srcdoc = assembleFrontendDocument({
        view,
        compiledScript,
        snapshot: snap,
        mediaOrigin,
      })
    } else {
      const fail = (cause: unknown) => {
        if (session !== host) return
        report({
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
        csp: frontendCsp(props.snapshot, mediaOrigin),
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
      text: props.draftText,
      status: props.status,
      composer: props.composer,
      onRpc: props.onRpc,
    }),
    (next, prev) => {
      if (!iframeEl) return
      const draft = () => (next.draft ? { ...next.draft, text: next.text ?? "" } : null)
      const snapshot = () => ({
        ...next.snap,
        draft: draft(),
        status: next.status ?? next.snap.status,
        composer: next.composer ?? next.snap.composer,
      })
      if (!session || next.source !== prev?.source) {
        session?.close()
        clearFaults(frame)
        session = mountHost(iframeEl, next.source, snapshot(), next.onRpc)
        return
      }
      if (next.snap !== prev.snap) session.pushSnapshot(next.reason, snapshot())
      if (next.draft !== prev.draft) session.pushDraft(draft())
      else if (next.draft && next.text !== prev.text && next.text !== undefined)
        session.pushDraftText(next.draft.runId, next.text)
      if (next.status && next.status !== prev.status) session.pushStatus(next.status)
      if (next.composer && next.composer !== prev.composer) session.pushComposer(next.composer.text, next.composer.note)
    },
  )
  onSettled(() => () => {
    session?.close()
    session = undefined
    clearFaults(frame)
  })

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
