// Sticky turn ruler and floating bottom navigation dock for the Timeline graph pane (timeline.tsx).
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, For, Show } from "solid-js"
import { Caret, Expand, Up } from "./icons.tsx"
import { type Cell, DRAFT, type Thread } from "./lanes.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

export const TimelineRail = (props: {
  threads: readonly Thread[]
  threadRowsTop: (i: number) => number
  viewRange: { minY: number; maxY: number }
  step: number
  rulerWidth: number
  plotHeight: number
  scale: number
  line: readonly Node[]
  selCell: Cell | undefined
  headCell: Cell | undefined
  onJumpTurn: (threadIdx: number, row: number) => void
}) => (
  <div class="tl-rail" style={{ width: `${props.rulerWidth}px`, height: `${props.plotHeight}px` }}>
    <For each={props.threads} keyed={(th) => th.root ?? DRAFT}>
      {(th, i) => {
        const range = createMemo(
          () => {
            const { minY, maxY } = props.viewRange
            const base = props.threadRowsTop(i())
            const start = Math.max(0, Math.floor((minY - base) / props.step))
            const end = Math.min(th().rows - 1, Math.ceil((maxY - base) / props.step))
            return end < start ? { start: 0, end: -1 } : { start, end }
          },
          { equals: (a, b) => a.start === b.start && a.end === b.end },
        )
        const rows = createMemo(() => {
          const { start, end } = range()
          return end < start ? [] : Array.from({ length: end - start + 1 }, (_, k) => start + k)
        })
        return (
          <For each={rows()}>
            {(r) => (
              <button
                type="button"
                class="tl-tick"
                data-lit={props.line[0]?.id === th().root && r < props.line.length ? "" : undefined}
                data-active={props.selCell?.thread === i() && props.selCell?.row === r ? "" : undefined}
                data-head={props.headCell?.thread === i() && props.headCell?.row === r ? "" : undefined}
                aria-label={
                  props.threads.length > 1 && th().root !== null
                    ? t("timeline.jumpTurnThread", { root: th().root!, n: r + 1 })
                    : t("timeline.jumpTurn", { n: r + 1 })
                }
                style={{
                  top: `${Math.round((props.threadRowsTop(i()) + r * props.step + 23) * props.scale - 12)}px`,
                }}
                onClick={() => props.onJumpTurn(i(), r)}
              >
                T{r + 1}
              </button>
            )}
          </For>
        )
      }}
    </For>
  </div>
)

export const TimelineDock = (props: {
  visible: boolean
  canPrev: boolean
  canNext: boolean
  canHead: boolean
  headAway: boolean
  overview: boolean
  onPrev: () => void
  onNext: () => void
  onHead: () => void
  onToggleOverview: () => void
}) => (
  <Show when={props.visible}>
    <div class="tl-dock" role="toolbar" aria-label={t("common.timeline")}>
      <Tip label={t("timeline.prevTurn")} class="tl-dock-btn" disabled={!props.canPrev} onClick={props.onPrev}>
        <Up aria-hidden="true" />
      </Tip>
      <Tip label={t("timeline.nextTurn")} class="tl-dock-btn" disabled={!props.canNext} onClick={props.onNext}>
        <Caret aria-hidden="true" />
      </Tip>
      <Tip
        label={t("timeline.jumpHead")}
        class="tl-dock-btn head"
        data-away={props.headAway ? "" : undefined}
        disabled={!props.canHead}
        onClick={props.onHead}
      >
        <span class="tl-head-dot" aria-hidden="true" />
        <span>{t("timeline.currentBadge")}</span>
      </Tip>
      <Tip
        label={props.overview ? t("timeline.actualSize") : t("timeline.overview")}
        class="tl-dock-btn"
        aria-pressed={props.overview ? "true" : "false"}
        onClick={props.onToggleOverview}
      >
        <Expand aria-hidden="true" />
      </Tip>
    </div>
  </Show>
)
