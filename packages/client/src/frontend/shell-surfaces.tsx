// The reader's frame around whatever draws its flow (App.tsx's turns, or a card's stream view): its top and bottom
// docks, its side dock (a column, a drawer under 72rem), the composer; or a card's stage owning all of it, kept mounted
// while the player looks at the reader beneath it (stage-chrome.tsx). Every view here is a head view (head-views.tsx).
import { resolveFrame, type ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { type JSX } from "@solidjs/web"
import { createEffect, Show } from "solid-js"
import { storyCard } from "../card-view.ts"
import { Drawer } from "../controls.tsx"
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
  /** A band's height: the largest its mounted views declare. A side column's width is the panel's `--side-dock`. */
  const band = () => (props.slot === "side" ? undefined : { height: `${slotExtent(props.views)}px` })
  const drawer = () => props.slot === "side" && !wide()
  return (
    <Show when={props.views.length > 0}>
      <Show
        when={drawer()}
        fallback={
          <aside
            class="frontend-dock"
            id={props.slot === "side" ? "side-dock" : undefined}
            aria-label={props.slot === "side" ? t("side.dock") : undefined}
            data-dock={props.slot}
            style={band()}
          >
            <HeadViews card={props.card} views={props.views} />
          </aside>
        }
      >
        <Drawer
          open={dockOpen()}
          onClose={closeDock}
          side="right"
          label={t("side.dock")}
          id="side-dock"
          class="dock-drawer"
          style={{ "--side-dock": `${slotExtent(props.views)}px` }}
          initialFocus="content"
          finalFocus={DOCK_KEY}
          keepMounted
        >
          <aside class="frontend-dock" data-dock="side">
            <HeadViews card={props.card} views={props.views} />
          </aside>
        </Drawer>
      </Show>
    </Show>
  )
}

/** The reader as the card's views shape it. `flow`: the host's own reading flow, drawn unless a stream view draws it;
 *  `composer`: the box, kept whoever draws the flow. A stage owns all of it until the player leaves it. */
export const ReaderFrontendShell = (props: {
  readonly covered?: boolean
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
        <Show when={card()}>{(c) => <DockSlot card={c()} views={side()} slot="side" />}</Show>
      </Show>
    </div>
  )
}
