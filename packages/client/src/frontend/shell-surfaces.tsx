import {
  eligibleStreamViews,
  eligibleSurfaceViews,
  isViewInteractive,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type {
  CommittedTurnView,
  FrontendRpcCall,
  FrontendStatus,
  InFlightDraftView,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { effectiveDock, resolveFrame, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { bindLayer } from "@ui-sdk/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "../bridge.ts"
import { t } from "../i18n.ts"
import { composition } from "../composition.ts"
import { registry } from "../atom.ts"
import { stories } from "../library.ts"
import { wide } from "../viewport.ts"
import { closeDock, dockOpen, setSideDocked } from "./dock-drawer.tsx"
import { open } from "../pages.ts"
import { Probe } from "../icons.tsx"
import {
  buildNodeSnapshot,
  createReaderDraft,
  createReaderDraftText,
  createReaderLine,
  createReaderStatus,
  createSettledNodes,
  FrontendSandbox,
  StreamViewSlot,
  isCheckoutTransition,
  runReaderRpc,
  sameViews,
} from "./surfaces.tsx"

/** The side dock's key in the narrow strip (dock-drawer.tsx `DockKey`). */
const DOCK_KEY = '[aria-controls="side-dock"]'

/** A dock slot's extent, a side column's width or a band's height: the largest its mounted views resolve to. */
const slotExtent = (views: readonly ViewSpec[]): number =>
  Math.max(
    0,
    ...views.map((v) => {
      const frame = resolveFrame(v)
      return frame.surface !== "dock" ? 0 : "width" in frame ? frame.width : frame.height
    }),
  )

/** Empty stories have no node-level applicability record. A consuming view may opt into the empty snapshot, and a
 *  stage is the story's opening surface by default when the card has no greetings. */
const emptySurfaceViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stage",
  noGreetings = false,
): readonly ViewSpec[] =>
  eligibleSurfaceViews(
    views
      ?.filter((view) => view.mountOnEmpty || (surface === "stage" && noGreetings))
      .map((view) => (surface === "stage" && noGreetings ? { ...view, mountOnEmpty: true } : view)),
    surface,
    { theater: {}, applicableViews: [] },
  )

const DockSurface = (props: {
  readonly card: CardView | null | undefined
  readonly headNode: Node | undefined
  readonly storyId: string
  readonly line: readonly CommittedTurnView[]
  readonly status: FrontendStatus
  readonly draft: InFlightDraftView | null
  readonly draftText: string
  readonly composer: { readonly text: string; readonly note: string }
  readonly slot: "side" | "top" | "bottom"
}) => {
  const views = createMemo(
    () => {
      if (!props.card?.views?.length) return []
      if (!props.headNode)
        return emptySurfaceViews(props.card.views, "dock").filter((v) => effectiveDock(v) === props.slot)
      return eligibleSurfaceViews(props.card.views, "dock", {
        theater: props.headNode.theater,
        applicableViews: props.headNode.applicableViews,
      }).filter((v) => effectiveDock(v) === props.slot)
    },
    { equals: sameViews },
  )
  /** A band's height: the largest its mounted views declare. A side column's width is the panel's `--side-dock`. */
  const band = () => (props.slot === "side" ? undefined : { height: `${slotExtent(views())}px` })
  const drawer = () => props.slot === "side" && !wide()
  let aside: HTMLElement | undefined
  // open, the drawer is a layer of its own: Escape or a press outside it (its scrim) closes it, its key does not. The
  // focus moves into the panel as it opens and back to the key as it closes, unless it went elsewhere meanwhile, the
  // screen turned wide (the panel is a column the focus may stay in) or a page now covers the reader.
  createEffect(
    () => drawer() && dockOpen(),
    (layer) => {
      const panel = aside
      if (!layer || !panel) return
      panel.focus({ preventScroll: true })
      const unbind = bindLayer(panel, {
        contains: (target) => target instanceof Element && target.closest(DOCK_KEY) !== null,
        onDismiss: () => closeDock(),
      })
      return () => {
        unbind()
        requestAnimationFrame(() => {
          const held = document.activeElement
          if (!panel.inert || panel.parentElement?.closest("[inert]")) return
          if (held !== document.body && !panel.contains(held)) return
          document.querySelector<HTMLElement>(DOCK_KEY)?.focus({ preventScroll: true })
        })
      }
    },
  )

  return (
    <For each={[props.storyId]} keyed={(id) => id}>
      {() => {
        let prevHead: Node | undefined
        const reason = createMemo<"update" | "checkout">(() => {
          const next = props.headNode
          const r = isCheckoutTransition(prevHead, next) ? "checkout" : "update"
          prevHead = next
          return r
        })
        return (
          <Show when={views().length && props.card}>
            <aside
              ref={(el) => (aside = el)}
              class="frontend-dock"
              id={props.slot === "side" ? "side-dock" : undefined}
              aria-label={props.slot === "side" ? t("side.dock") : undefined}
              data-dock={props.slot}
              data-drawer={drawer() ? (dockOpen() ? "open" : "closed") : undefined}
              tabindex={props.slot === "side" ? -1 : undefined}
              inert={drawer() && !dockOpen()}
              style={band()}
            >
              <For each={views()} keyed={(v) => v.id}>
                {(view) => {
                  const snap = createMemo(() => {
                    const c = registry.get(composition)
                    return buildNodeSnapshot({
                      view: view(),
                      card: props.card!,
                      node: props.headNode,
                      line: props.line,
                      latest: true,
                      interactive: isViewInteractive(view(), { head: true, busy: props.status.busy }),
                      status: props.status,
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
                      draft={props.draft}
                      draftText={props.draftText}
                      status={props.status}
                      composer={props.composer}
                      onRpc={handleRpc}
                    />
                  )
                }}
              </For>
            </aside>
          </Show>
        )
      }}
    </For>
  )
}

/** Reader-shell layout wrapper hosting `stage` full takeover and `dock` (`side`/`top`/`bottom`) surfaces. */
export const ReaderFrontendShell = (props: {
  readonly card: CardView | null | undefined
  readonly nodes: readonly Node[]
  readonly covered?: boolean
  readonly scrollContent: JSX.Element
  readonly footerContent: JSX.Element
}) => {
  const [escapedStage, setEscapedStage] = createSignal(false)
  const inFlight = createReaderDraft()
  const draftText = createReaderDraftText()
  const comp = read(composition)
  const lib = read(stories)
  const storyId = () => String(lib()?.current ?? "story")
  createEffect(
    () => storyId(),
    () => {
      setEscapedStage(false)
    },
  )
  const status = createReaderStatus()
  const composer = createMemo(() => ({ text: comp().text, note: comp().note }), {
    equals: (a, b) => a.text === b.text && a.note === b.note,
  })
  const settled = createSettledNodes(() => props.nodes, storyId)
  const headNode = () => settled().at(-1)

  const stageViews = createMemo(
    () => {
      const head = headNode()
      if (!props.card?.views?.length) return []
      if (!head) return emptySurfaceViews(props.card.views, "stage", !props.card.greetings?.length)
      return eligibleSurfaceViews(props.card.views, "stage", {
        theater: head.theater,
        applicableViews: head.applicableViews,
      })
    },
    { equals: sameViews },
  )
  const stageActive = () => stageViews().length > 0 && !escapedStage()
  const minimalChrome = () => stageActive() && stageViews().some((view) => view.chrome === "minimal")
  const streamViews = createMemo(
    () =>
      eligibleStreamViews(props.card?.views, {
        theater: headNode()?.theater ?? {},
        applicableViews: headNode()?.applicableViews,
      }),
    { equals: sameViews },
  )
  const sideDocks = createMemo(
    () => {
      const head = headNode()
      if (stageActive() || !props.card?.views?.length || !head) return []
      return eligibleSurfaceViews(props.card.views, "dock", {
        theater: head.theater,
        applicableViews: head.applicableViews,
      }).filter((v) => effectiveDock(v) === "side")
    },
    { equals: sameViews },
  )
  const hasSideDock = () => sideDocks().length > 0
  createEffect(
    () => hasSideDock(),
    (on) => {
      setSideDocked(on)
      return () => setSideDocked(false)
    },
  )
  // a screen turned wide shows the column; turned narrow again, the drawer starts closed. A page laid over the reader
  // closes it too, so it is closed under that page and when the reader shows again.
  createEffect(
    () => wide() || !!props.covered,
    (shut) => {
      if (shut) closeDock()
    },
  )
  const line = createReaderLine(settled)

  return (
    <div
      class={{ panel: true, "has-side-dock": hasSideDock() }}
      style={hasSideDock() ? { "--side-dock": `${slotExtent(sideDocks())}px` } : undefined}
      data-covered={props.covered ? "true" : undefined}
      data-chrome={minimalChrome() ? "minimal" : undefined}
      inert={props.covered}
    >
      <Show
        when={!stageActive()}
        fallback={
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
                <div class="frontend-stage" data-slot="stage-view">
                  <Show when={minimalChrome()}>
                    <nav class="minimal-capsule" aria-label={t("side.minimalChrome")}>
                      <span class="minimal-status" role="status">
                        {status().busy ? t("side.storyBusy") : t("side.modelReady")}
                      </span>
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={t("side.inspector")}
                        onClick={() => {
                          const id = headNode()?.id
                          if (id !== undefined) open({ inspect: id })
                        }}
                      >
                        <Probe />
                      </button>
                      <button type="button" class="minimal-native" onClick={() => setEscapedStage(true)}>
                        {t("side.nativeReader")}
                      </button>
                    </nav>
                  </Show>
                  <For each={stageViews()} keyed={(v) => v.id}>
                    {(view) => {
                      const snap = createMemo(() => {
                        const c = registry.get(composition)
                        return buildNodeSnapshot({
                          view: view(),
                          card: props.card!,
                          node: headNode(),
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
              )
            }}
          </For>
        }
      >
        <div class="reader-body">
          <DockSurface
            card={props.card}
            headNode={headNode()}
            storyId={storyId()}
            line={line()}
            status={status()}
            draft={inFlight()}
            draftText={draftText()}
            composer={composer()}
            slot="top"
          />
          <Show when={streamViews().length} fallback={props.scrollContent}>
            <StreamViewSlot card={props.card} nodes={props.nodes} />
          </Show>
          <DockSurface
            card={props.card}
            headNode={headNode()}
            storyId={storyId()}
            line={line()}
            status={status()}
            draft={inFlight()}
            draftText={draftText()}
            composer={composer()}
            slot="bottom"
          />
          {props.footerContent}
        </div>
        <Show when={hasSideDock() && !wide()}>
          <div class="dock-scrim" data-open={dockOpen() ? "" : undefined} aria-hidden="true" />
        </Show>
        <DockSurface
          card={props.card}
          headNode={headNode()}
          storyId={storyId()}
          line={line()}
          status={status()}
          draft={inFlight()}
          draftText={draftText()}
          composer={composer()}
          slot="side"
        />
      </Show>
    </div>
  )
}
