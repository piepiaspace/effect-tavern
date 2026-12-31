// The reader's frame around whatever draws its flow (App.tsx's turns, or a card's stream view): its top and bottom
// docks, its side dock (a column, a drawer under 72rem), the composer; or a card's stage owning all of it, kept mounted
// while the player looks at the reader beneath it (stage-chrome.tsx). Every view here is a head view (head-views.tsx).
import { resolveFrame, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { type JSX } from "@solidjs/web"
import { bindLayer } from "@ui-sdk/core"
import { createEffect, Show } from "solid-js"
import { storyCard } from "../card-view.ts"
import { t } from "../i18n.ts"
import { StreamFoot } from "../reader-foot.tsx"
import { wide } from "../viewport.ts"
import { closeDock, dockOpen, docksAt } from "./dock-drawer.tsx"
import { createHeadViews, HeadViews, readerHead, readerStage } from "./head-views.tsx"
import { stageShown } from "./stage-chrome.tsx"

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

const DockSlot = (props: {
  readonly card: CardView
  readonly views: readonly ViewSpec[]
  readonly slot: "side" | "top" | "bottom"
}) => {
  const dockLabel = () =>
    props.slot === "top" ? t("side.dockTop") : props.slot === "bottom" ? t("side.dockBottom") : t("side.dock")
  /** A band's height: the largest its mounted views declare. A side column's width is the panel's `--side-dock`. */
  const band = () => (props.slot === "side" ? undefined : { height: `${slotExtent(props.views)}px` })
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
          if (held !== document.body && held?.tagName !== "MAIN" && !panel.contains(held)) return
          document.querySelector<HTMLElement>(DOCK_KEY)?.focus({ preventScroll: true })
        })
      }
    },
  )
  return (
    <Show when={props.views.length > 0}>
      <aside
        ref={(el) => (aside = el)}
        class="frontend-dock"
        id={props.slot === "side" ? "side-dock" : undefined}
        aria-label={dockLabel()}
        data-dock={props.slot}
        data-drawer={drawer() ? (dockOpen() ? "open" : "closed") : undefined}
        tabindex={props.slot === "side" ? -1 : undefined}
        inert={drawer() && !dockOpen()}
        style={band()}
      >
        <HeadViews card={props.card} views={props.views} />
      </aside>
    </Show>
  )
}

/** The reader as the card's views shape it. `flow`: the host's own reading flow, drawn unless a stream view draws it;
 *  `composer`: the box, kept whoever draws the flow. A stage owns all of it until the player leaves it. */
export const ReaderFrontendShell = (props: {
  readonly covered?: boolean
  readonly heading?: JSX.Element
  readonly flow: JSX.Element
  readonly composer: JSX.Element
}) => {
  const card = () => storyCard.current
  const stageViews = readerStage
  const streamViews = createHeadViews(card, "stream")
  const onStage = () => stageShown() !== undefined
  const [side, top, bottom] = [docksAt("side"), docksAt("top"), docksAt("bottom")]
  const hasSideDock = () => side().length > 0
  // a screen turned wide shows the column; turned narrow again, the drawer starts closed. A page laid over the reader
  // closes it too, so it is closed under that page and when the reader shows again; and so does a side dock gone.
  createEffect(
    () => wide() || !!props.covered || !hasSideDock(),
    (shut) => {
      if (shut) closeDock()
    },
  )

  return (
    <div
      class={{ panel: true, "has-side-dock": hasSideDock() }}
      style={hasSideDock() ? { "--side-dock": `${slotExtent(side())}px` } : undefined}
      data-covered={props.covered ? "true" : undefined}
      inert={props.covered}
    >
      {props.heading}
      <Show when={stageViews().length > 0 && card()}>
        {(c) => (
          <div class="frontend-stage" data-slot="stage-view" hidden={!onStage()}>
            <HeadViews card={c()} views={stageViews()} />
          </div>
        )}
      </Show>
      <Show when={!onStage()}>
        <div class="reader-body">
          <Show when={card()}>{(c) => <DockSlot card={c()} views={top()} slot="top" />}</Show>
          <Show when={streamViews().length > 0 && card()} fallback={props.flow}>
            {(c) => (
              <>
                <div class="frontend-stream" data-slot="stream-view">
                  <HeadViews card={c()} views={streamViews()} />
                </div>
                <StreamFoot node={readerHead.node()} />
              </>
            )}
          </Show>
          <Show when={card()}>{(c) => <DockSlot card={c()} views={bottom()} slot="bottom" />}</Show>
          {props.composer}
        </div>
        <Show when={hasSideDock() && !wide()}>
          <div class="dock-scrim" data-open={dockOpen() ? "" : undefined} aria-hidden="true" />
        </Show>
        <Show when={card()}>{(c) => <DockSlot card={c()} views={side()} slot="side" />}</Show>
      </Show>
    </div>
  )
}
