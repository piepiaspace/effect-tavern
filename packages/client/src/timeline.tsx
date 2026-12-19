// Timeline: log-tree page over the reader (lanes.ts layout, .inspect chrome, timeline.css rail/node pane).
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import {
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { Back } from "./icons.tsx"
import { TimelineDock, TimelineRail } from "./timeline-nav.tsx"
import { TimelineNodePane } from "./timeline-node.tsx"
import { type Cell, DRAFT, layout } from "./lanes.ts"
import { excerpt } from "./markdown-blocks.ts"
import { SiblingKind } from "./turn-actions.tsx"
import { heading, lineOf, sceneOf } from "./record.ts"
import { close, open } from "./pages.ts"
import { card } from "./card-view.ts"
import { draft, draftParent, draftText, type Id, log, working } from "./turn-state.ts"
import { path, prose } from "./reading-line.ts"
import { registry } from "./atom.ts"
import { turn } from "./turn.ts"
import { dropNodes } from "./wire.ts"
import { notify } from "./toast.tsx"
import { t } from "./i18n.ts"

// px: station width, lane gap, row step, turn ruler, padding, thread band, thread gap, dock clearance, and knot offset
const [LANE, GAP, STEP, RULER, PAD, BAND, THREAD_GAP, DOCK_PAD] = [136, 10, 70, 56, 12, 32, 14, 68]
const OVERVIEW_SCALE = 0.68
const KNOT = { x: 7, y: 14 }
const [OVERSCAN, HYSTERESIS] = [STEP * 6, STEP * 2] // 420px overscan (~6 rows); shift after eating 2 rows
const CELL = "absolute flex h-[46px] flex-col justify-center gap-half rounded-base py-1 pr-2 pl-4 text-left"
const CELL_ROW1 = "flex min-w-0 items-center gap-1 font-mono text-caption leading-[1.2]"
const CELL_ROW2 = "truncate text-footnote leading-[1.35]"
const CELL_WHERE = "min-w-0 flex-1 truncate font-sans text-ink-3"
const cellClass = (sel: boolean, isLit: boolean) => [
  CELL,
  sel
    ? "z-[1] bg-alpha-2 text-ink hairline-strong"
    : [isLit ? "text-ink" : "text-ink-3", "hover:bg-alpha-1", "hover:text-ink", "active:bg-alpha-2", "active:text-ink"],
]
const nidClass = (sel: boolean) => ({ "flex-none font-semibold": true, "rounded-sm bg-ink px-1 text-surface-1": sel })

const textOf = (n: Node) => lineOf(n) || excerpt(prose(n))

const createKeySelector = <K extends number | string>(source: () => K | null | undefined) => {
  let prev: K | null | undefined = null
  const map = createProjection<Record<PropertyKey, boolean>>((draft) => {
    const next = source()
    if (prev != null && prev !== next) delete draft[prev]
    if (next != null) draft[next] = true
    prev = next
  }, {})
  return (key: K) => Boolean(map[key])
}

const sameCells = (a: readonly Cell[], b: readonly Cell[]) => a.length === b.length && a.every((c, i) => c === b[i])

export const Timeline = () => {
  const all = read(log)
  const line = read(path)
  const d = read(draft)
  const dText = read(draftText)
  const parent = read(draftParent)
  const view = read(card)
  const busy = read(working) // the story stays put while a turn is in flight: no checkout, no drop (as in the reader)
  const [selected, setSelected] = createSignal<Id | null>(registry.get(log).head)
  const [pane, setPane] = createSignal<"pipeline" | "node">("pipeline") // the inspector's names: its pane switch is inherited
  const [overview, setOverview] = createSignal(false)
  const [headAway, setHeadAway] = createSignal(false)
  const scale = () => (overview() ? OVERVIEW_SCALE : 1)
  const onLine = createMemo(() => new Set(line().map((n) => n.id)))
  const laid = createMemo(() => layout(all(), lineOf, parent()))
  // pixel geometry: threads stacked, each under its band with its own rows
  const geo = createMemo(() => {
    let y = PAD
    const threads = laid().threads.map((t) => {
      const top = y
      y = top + BAND + t.rows * STEP + THREAD_GAP
      return { top, rows: top + BAND, lanes: t.lanes }
    })
    const lanes = Math.max(1, ...threads.map((t) => t.lanes))
    return { threads, width: PAD * 2 + lanes * (LANE + GAP) - GAP, height: y + DOCK_PAD }
  })
  const plotW = () => RULER + Math.ceil(geo().width * scale())
  const plotH = () => Math.ceil(geo().height * scale())
  const xy = (c: Cell) => ({ x: PAD + c.lane * (LANE + GAP), y: geo().threads[c.thread].rows + c.row * STEP })
  const knot = (c: Cell) => ({ x: xy(c).x + KNOT.x, y: xy(c).y + KNOT.y })
  const node = (id: Id) => all().nodes.get(id)
  const sel = () => (selected() === null ? undefined : node(selected()!))
  const selCell = createMemo(() => (selected() === null ? undefined : laid().at.get(selected()!)))
  const headCell = createMemo(() => {
    const h = all().head
    return h === null ? undefined : laid().at.get(h)
  })
  const prevId = createMemo(() => sel()?.parent ?? null)
  const nextId = createMemo<Id | null>(() => {
    const cur = sel()
    if (!cur) return null
    const pathNodes = line()
    const idx = pathNodes.findIndex((n) => n.id === cur.id)
    if (idx >= 0 && idx + 1 < pathNodes.length) return pathNodes[idx + 1].id
    const first = laid().cells.find((c) => c.parent === cur.id && c.ids.length > 0)
    return first?.ids[0] ?? null
  })
  // where checkout(selected) lands: the newest leaf under it
  const target = createMemo(() => (sel() ? L.leaf(all(), sel()!.id) : null)) // read by every station: once per change
  const isSelected = createKeySelector(() => selected())
  const isHead = createKeySelector(() => all().head)
  const isTargetId = createKeySelector(() => target())
  const isTarget = (id: Id) => isTargetId(id) && !isSelected(id) && !isHead(id)
  const lit = (c: Cell) => c.ids.length > 0 && c.ids.some((i) => onLine().has(i))

  // Viewport culling: precompute deterministic pixel bounds per cell once per layout, then slice to the visible
  // scroll window ± OVERSCAN. Initialize around `head` so the first frame mounts the head's neighborhood directly.
  const cellBounds = createMemo(() => {
    const g = geo()
    const l = laid()
    return l.cells.map((c) => {
      const y = g.threads[c.thread].rows + c.row * STEP
      const p = c.parent !== null ? l.at.get(c.parent) : undefined
      const py = p ? g.threads[p.thread].rows + p.row * STEP : y
      return { c, y, edgeMinY: Math.min(y, py), edgeMaxY: Math.max(y, py) + KNOT.y }
    })
  })
  const initialRange = untrack(() => {
    const h = all().head
    const hc = h !== null ? laid().at.get(h) : undefined
    const cy = hc ? geo().threads[hc.thread].rows + hc.row * STEP : 0
    return { minY: Math.max(0, cy - 600 - OVERSCAN), maxY: cy + 600 + OVERSCAN }
  })
  const [viewRange, setViewRange] = createSignal(initialRange, {
    equals: (a, b) => a.minY === b.minY && a.maxY === b.maxY,
  })
  const sliceBounds = (pick: (b: ReturnType<typeof cellBounds>[number], minY: number, maxY: number) => boolean) =>
    createMemo(
      () => {
        const { minY, maxY } = viewRange()
        return cellBounds()
          .filter((b) => pick(b, minY, maxY))
          .map((b) => b.c)
      },
      { equals: sameCells },
    )
  const visibleCells = sliceBounds((b, minY, maxY) => b.y + STEP >= minY && b.y <= maxY)
  const visibleEdges = sliceBounds((b, minY, maxY) => b.edgeMaxY >= minY && b.edgeMinY <= maxY)
  let graphEl: HTMLElement | undefined
  let syncGraph: ((force?: boolean) => void) | undefined

  const focusCell = (c: Cell, behavior: ScrollBehavior = "smooth") => {
    const el = graphEl
    if (!el) return
    const s = untrack(scale)
    const pos = untrack(() => xy(c))
    const cx = RULER + pos.x * s + (LANE * s) / 2
    const cy = pos.y * s + (STEP * s) / 2
    const visW = Math.max(1, el.clientWidth - RULER)
    el.scrollTo({
      top: Math.max(0, cy - el.clientHeight / 2),
      left: Math.max(0, cx - RULER - visW / 2),
      behavior,
    })
  }
  const jumpToNode = (id: Id | null, behavior: ScrollBehavior = "smooth") => {
    if (id === null) return
    setSelected(id)
    const c = laid().at.get(id)
    if (c) focusCell(c, behavior)
  }
  const jumpToTurn = (threadIdx: number, row: number) => {
    const l = laid()
    const onPath = line().find((n) => {
      const c = l.at.get(n.id)
      return c?.thread === threadIdx && c.row === row
    })
    if (onPath) return jumpToNode(onPath.id)
    let best: Cell | undefined
    for (const c of l.cells) {
      if (c.thread === threadIdx && c.row === row && c.ids.length > 0 && (!best || c.lane < best.lane)) best = c
    }
    if (best) jumpToNode(best.ids[0])
  }
  const toggleOverview = () => {
    setOverview((v) => !v)
    requestAnimationFrame(() => {
      const anchor = selCell() ?? headCell()
      if (anchor) focusCell(anchor, "instant")
      syncGraph?.(true)
    })
  }

  const scrollTo = (id: Id) => document.getElementById(`node-${id}`)?.scrollIntoView({ block: "start" })
  const checkout = (id: Id) => (setSelected(L.leaf(all(), id)), turn.checkout(id))
  let pendingScroll: (() => void) | undefined
  const openInReader = (id: Id) => {
    pendingScroll?.()
    close()
    if (onLine().has(id)) return requestAnimationFrame(() => scrollTo(id))
    const stop = () => (clearTimeout(timer), unsub(), (pendingScroll = undefined))
    const unsub = registry.subscribe(
      path,
      (l) => l.some((n) => n.id === id) && (stop(), requestAnimationFrame(() => scrollTo(id))),
    )
    const timer = setTimeout(stop, 5000)
    pendingScroll = stop
    turn.checkout(id)
  }
  const inspect = (id: Id) => open({ inspect: id })
  const drop = async (id: Id) => {
    try {
      await dropNodes(id)
      setSelected(registry.get(log).head)
    } catch {
      notify.error(t("common.deleteFailed"))
    }
  }
  onSettled(() => {
    const el = graphEl
    if (!el) return
    const syncView = (force = false) => {
      const s = untrack(scale)
      const top = el.scrollTop / s
      const bottom = (el.scrollTop + (el.clientHeight || 800)) / s
      const hc = untrack(headCell)
      if (hc) {
        const pos = untrack(() => xy(hc))
        const left = RULER + pos.x * s
        const right = left + LANE * s
        const topPx = pos.y * s
        const bottomPx = topPx + 46 * s
        const visible =
          right > el.scrollLeft + RULER &&
          left < el.scrollLeft + el.clientWidth &&
          bottomPx > el.scrollTop &&
          topPx < el.scrollTop + el.clientHeight
        setHeadAway(!visible)
      } else {
        setHeadAway(false)
      }
      const cur = untrack(viewRange)
      if (!force && top >= cur.minY + HYSTERESIS && bottom <= cur.maxY - HYSTERESIS) return
      const minY = Math.max(0, top - OVERSCAN)
      const maxY = bottom + OVERSCAN
      if (minY === cur.minY && maxY === cur.maxY) return
      setViewRange({ minY, maxY })
    }
    syncGraph = syncView
    const hc = untrack(headCell)
    if (hc) focusCell(hc, "instant")
    syncView(true)
    let raf: number | undefined
    const onScroll = () => {
      if (raf !== undefined) return
      raf = requestAnimationFrame(() => {
        raf = undefined
        syncView()
      })
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    const ro = new ResizeObserver(() => syncView())
    ro.observe(el)
    return () => {
      if (syncGraph === syncView) syncGraph = undefined
      if (raf !== undefined) cancelAnimationFrame(raf)
      el.removeEventListener("scroll", onScroll)
      ro.disconnect()
    }
  })
  createEffect(
    () => [headCell(), all().head, geo()] as const,
    () => {
      if (!syncGraph) return
      const raf = requestAnimationFrame(() => syncGraph?.(true))
      return () => cancelAnimationFrame(raf)
    },
    { defer: true },
  )

  const Single = (p: { c: Cell; id: Id }) => {
    const n = () => node(p.id)!
    return (
      <button
        type="button"
        class={cellClass(isSelected(p.id), onLine().has(p.id))}
        style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
        aria-current={isHead(p.id) ? "true" : undefined}
        aria-label={t("timeline.cellLabel", { n: p.c.row + 1, id: p.id })}
        onClick={() => setSelected(p.id)}
      >
        <div class={CELL_ROW1}>
          <span class={nidClass(isSelected(p.id))}>#{p.id}</span>
          <Show when={n().sibling}>
            <span class="inline-flex flex-none items-center text-ink-3 [&_svg]:size-[11px]">
              <SiblingKind of={n().sibling} />
            </span>
          </Show>
          <span class={CELL_WHERE}>{sceneOf(view()?.heading, all(), n()) ?? ""}</span>
          <Switch>
            <Match when={isHead(p.id)}>
              <span class="tag solid h-auto px-1">HEAD</span>
            </Match>
            <Match when={isTarget(p.id)}>
              <span class="tag ok h-auto px-1">→leaf</span>
            </Match>
            <Match when={n().proseStatus === "stopped" || n().proseStatus === "truncated"}>
              <span class="tag bad h-auto px-1">
                {t(n().proseStatus === "stopped" ? "timeline.stopBadge" : "timeline.truncBadge")}
              </span>
            </Match>
          </Switch>
        </div>
        <div class={CELL_ROW2}>
          <Show when={n().input.note && n().input.text}>
            <span class="tag mr-1 h-auto px-1">{t("timeline.notePill")}</span>
          </Show>
          {textOf(n())}
        </div>
      </button>
    )
  }
  // a turn's versions no one read on from, as one station: which of them is shown and how many there are. The pane's
  // list is where one is picked; a station is too narrow to hold a key per version
  const Cluster = (p: { c: Cell }) => {
    const at = () => {
      for (const id of [selected(), all().head, target()]) {
        if (id === null) continue
        const i = p.c.ids.indexOf(id)
        if (i >= 0) return i
      }
      return 0
    }
    const shown = () => node(p.c.ids[at()])!
    return (
      <button
        type="button"
        class={cellClass(p.c.ids.some(isSelected), lit(p.c))}
        style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
        aria-current={p.c.ids.some(isHead) ? "true" : undefined}
        aria-label={t("timeline.clusterLabel", { n: p.c.row + 1, k: p.c.ids.length })}
        onClick={() => setSelected(shown().id)}
      >
        <div class={CELL_ROW1}>
          <span class={nidClass(p.c.ids.some(isSelected))}>#{shown().id}</span>
          <span class="flex-none text-ink-3">
            {at() + 1}/{p.c.ids.length}
          </span>
          <span class={CELL_WHERE} />
          <Switch>
            <Match when={p.c.ids.some(isHead)}>
              <span class="tag solid h-auto px-1">HEAD</span>
            </Match>
            <Match when={p.c.ids.some(isTarget)}>
              <span class="tag ok h-auto px-1">→leaf</span>
            </Match>
            <Match when={shown().proseStatus === "stopped" || shown().proseStatus === "truncated"}>
              <span class="tag bad h-auto px-1">
                {t(shown().proseStatus === "stopped" ? "timeline.stopBadge" : "timeline.truncBadge")}
              </span>
            </Match>
          </Switch>
        </div>
        <div class={CELL_ROW2}>{textOf(shown())}</div>
      </button>
    )
  }
  const DraftCell = (p: { c: Cell }) => (
    <div
      class={[CELL, "italic", "text-ink-2"]}
      style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
      aria-label={t("timeline.draftLabel")}
    >
      <div class={CELL_ROW1}>
        <span class="flex-none font-semibold">{t("common.draft")}</span>
        <span class={CELL_WHERE}>{p.c.parent === null ? "root" : `#${p.c.parent}`}</span>
      </div>
      <div class={CELL_ROW2}>{d()?.input.text || d()?.input.note || excerpt(dText()) || t("timeline.writing")}</div>
    </div>
  )

  return (
    <div class="inspect timeline" data-pane={pane()}>
      <header class="top">
        <button class="icon" aria-label={t("common.backToStory")} onClick={close}>
          <Back />
        </button>
        <h1>{view()?.title}</h1>
        <span class="spacer" />
        <span class="sums">{t("timeline.nodesN", { n: all().nodes.size })}</span>
        <span class="panes">
          <Segment
            small
            label={t("common.view")}
            value={pane()}
            options={[
              { value: "pipeline", label: t("common.timeline") },
              { value: "node", label: `${t("common.node")} ${selected() === null ? "—" : `#${selected()}`}` },
            ]}
            onPick={setPane}
          />
        </span>
      </header>
      <div class="cols">
        <section class="pane pipeline graph" aria-label={t("common.timeline")}>
          <div class="tl-scroll scroller" ref={(el) => (graphEl = el)}>
            <div class="plot" style={{ width: `${plotW()}px`, height: `${plotH()}px` }}>
              <div
                class="tl-canvas"
                style={{
                  left: `${RULER}px`,
                  width: `${geo().width}px`,
                  height: `${geo().height}px`,
                  transform: overview() ? `scale(${OVERVIEW_SCALE})` : undefined,
                }}
              >
                <svg width={geo().width} height={geo().height} aria-hidden="true">
                  {/* each station: the rail up to its parent's knot (an elbow into a new lane just above the child), then its knot */}
                  <For each={visibleEdges()} keyed={(c) => c.ids.join()}>
                    {(c) => {
                      const b = () => knot(c())
                      const d = () => {
                        const a = knot(laid().at.get(c().parent!)!)
                        if (a.x === b().x) return `M${a.x} ${a.y}V${b().y}`
                        const e = b().y - 26
                        return `M${a.x} ${a.y}V${e - 8}C${a.x} ${e + 4} ${b().x} ${e - 4} ${b().x} ${e + 8}V${b().y}`
                      }
                      return (
                        <>
                          <Show when={c().parent !== null}>
                            <path
                              class={{ lit: lit(c()) && lit(laid().at.get(c().parent!)!), draft: !c().ids.length }}
                              d={d()}
                            />
                          </Show>
                          <g transform={`translate(${b().x} ${b().y})`}>
                            <Switch fallback={<circle class={{ dot: true, lit: lit(c()) }} r={lit(c()) ? 3.5 : 3} />}>
                              <Match when={!c().ids.length}>
                                <circle class="dot draft" r={3.5} />
                              </Match>
                              <Match when={c().ids.some(isHead)}>
                                <circle class="node-ring" r={6.5} />
                                <circle class="dot lit" r={3.5} />
                              </Match>
                              <Match when={c().ids.some(isTarget)}>
                                <circle class="node-ring target" r={6} />
                                <circle class="dot target" r={3} />
                              </Match>
                            </Switch>
                          </g>
                        </>
                      )
                    }}
                  </For>
                </svg>
                <For each={laid().threads} keyed={(th) => th.root ?? DRAFT}>
                  {(th, i) => (
                    <div
                      class="absolute inline-flex h-[22px] items-center justify-between gap-2 overflow-hidden whitespace-nowrap rounded-sm bg-alpha-1 px-2 font-mono text-caption text-ink-2 data-[active]:bg-alpha-2 data-[active]:font-semibold data-[active]:text-ink"
                      data-active={th().root !== null && onLine().has(th().root!) ? "" : undefined}
                      style={{
                        left: `${PAD}px`,
                        top: `${geo().threads[i()].top}px`,
                        width: `${Math.max(260, th().lanes * (LANE + GAP) - GAP)}px`,
                      }}
                    >
                      <span class="flex-none">{th().root === null ? t("common.draft") : `#${th().root}`}</span>
                      <Show when={th().root !== null && heading(view()?.heading, node(th().root!)!, all())}>
                        {(h) => <span class="min-w-0 flex-1 truncate">{h()}</span>}
                      </Show>
                      <span class="dim flex-none font-normal">
                        {t("timeline.nodesN", { n: th().root === null ? 1 : L.below(all(), th().root!) + 1 })}
                      </span>
                    </div>
                  )}
                </For>
                <For each={visibleCells()} keyed={(c) => c.ids.join()}>
                  {(c) => (
                    <Switch fallback={<Single c={c()} id={c().ids[0]} />}>
                      <Match when={!c().ids.length}>
                        <DraftCell c={c()} />
                      </Match>
                      <Match when={c().ids.length > 1}>
                        <Cluster c={c()} />
                      </Match>
                    </Switch>
                  )}
                </For>
              </div>
              <TimelineRail
                threads={laid().threads}
                threadRowsTop={(i) => geo().threads[i].rows}
                viewRange={viewRange()}
                step={STEP}
                rulerWidth={RULER}
                plotHeight={plotH()}
                scale={scale()}
                line={line()}
                selCell={selCell()}
                headCell={headCell()}
                onJumpTurn={jumpToTurn}
              />
            </div>
          </div>
          <TimelineDock
            visible={all().nodes.size > 0}
            canPrev={prevId() !== null}
            canNext={nextId() !== null}
            canHead={all().head !== null}
            headAway={headAway()}
            overview={overview()}
            onPrev={() => jumpToNode(prevId())}
            onNext={() => jumpToNode(nextId())}
            onHead={() => jumpToNode(all().head)}
            onToggleOverview={toggleOverview}
          />
        </section>
        <TimelineNodePane
          all={all()}
          sel={sel()}
          target={target()}
          busy={busy()}
          headingSpec={view()?.heading}
          onLine={onLine()}
          isHead={isHead}
          onSelect={setSelected}
          onCheckout={checkout}
          onOpenInReader={openInReader}
          onInspect={inspect}
          onDrop={drop}
        />
      </div>
    </div>
  )
}
