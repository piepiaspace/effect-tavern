// The Timeline: the session's log tree as a page over the reader, the Inspector's sibling. Every branch and version as a
// station on a rail: a knot on the line, two lines of text beside it; src/lanes.ts places them and never reads head,
// so head, the reading line and the draft are highlights over a picture that holds still. Two steps: a tap selects a
// station and the right pane shows it (where a checkout would land, what is below it, its versions); the pane's
// actions are Checkout, Open in reader, Inspect and Drop subtree. The phone shows one pane at a time (Timeline |
// Node); Escape returns to the story. The page reuses the Inspect page's chrome (.inspect: top bar, panes, section
// heads, pills); timeline.css adds the rail and the node pane's own pieces. No boxes: the rail, the knots and the
// weight of the ink say what is where; only the selected station sits on a surface.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, createProjection, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js"
import { read } from "./bridge.ts"
import { dialogHandle, Prompt, Segment } from "./controls.tsx"
import { Back, Chat, Checkout, Probe, Stack, Trash } from "./icons.tsx"
import { type Cell, DRAFT, layout } from "./lanes.ts"
import { excerpt } from "./markdown-blocks.ts"
import { plain, Prose } from "./prose.tsx"
import { SiblingKind } from "./readings.tsx"
import { apart, heading, lineOf, sceneOf, versions } from "./record.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { close, open } from "./pages.ts"
import { card, draft, draftParent, type Id, log, path, prose, registry, working } from "./store.ts"
import { turn } from "./turn.ts"
import { dropNodes } from "./wire.ts"
import { t } from "./i18n.ts"

// px: station width, lane gap, row step, turn ruler, padding, thread band, thread gap, and knot offset
const [LANE, GAP, STEP, RULER, PAD, BAND, THREAD_GAP] = [136, 10, 70, 40, 10, 32, 14]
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
  const parent = read(draftParent)
  const view = read(card)
  const busy = read(working) // the story stays put while a turn is in flight: no checkout, no drop (as in the reader)
  const [selected, setSelected] = createSignal<Id | null>(registry.get(log).head)
  const [pane, setPane] = createSignal<"pipeline" | "node">("pipeline") // the inspector's names: its pane switch is inherited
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
    return { threads, width: RULER + PAD * 2 + lanes * (LANE + GAP) - GAP, height: y }
  })
  const xy = (c: Cell) => ({ x: RULER + PAD + c.lane * (LANE + GAP), y: geo().threads[c.thread].rows + c.row * STEP })
  const knot = (c: Cell) => ({ x: xy(c).x + KNOT.x, y: xy(c).y + KNOT.y })
  const node = (id: Id) => all().nodes.get(id)
  const sel = () => (selected() === null ? undefined : node(selected()!))
  /** The drop's one question: the node and what follows it, or the node alone. */
  const dropAsk = (id: Id) => {
    const k = L.below(all(), id)
    return k ? t("timeline.dropConfirm", { id, n: k }) : t("timeline.dropOne", { id })
  }
  // where checkout(selected) lands: the newest leaf under it
  const target = createMemo(() => (sel() ? L.leaf(all(), sel()!.id) : null)) // read by every station: once per change
  const depth = (id: Id) => L.chain(all(), id).length
  const vs = createMemo(() => (sel() ? versions(all(), sel()!) : { list: [], index: -1, varied: false }))
  const told = createMemo(() => apart(vs().list.map((s) => plain(prose(s)))))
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
  const [viewRange, setViewRange] = createSignal(initialRange)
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

  const scrollTo = (id: Id) => document.getElementById(`node-${id}`)?.scrollIntoView({ block: "start" })
  const checkout = (id: Id) => {
    setSelected(L.leaf(all(), id))
    turn.checkout(id)
  }
  // in the reader: a node on the line is scrolled to; one off it is checked out first, scrolled to once it is there
  const openInReader = (id: Id) => {
    close()
    if (onLine().has(id)) return requestAnimationFrame(() => scrollTo(id))
    const unsub = registry.subscribe(path, (l) => {
      if (!l.some((n) => n.id === id)) return
      unsub()
      requestAnimationFrame(() => scrollTo(id))
    })
    turn.checkout(id)
  }
  const inspect = (id: Id) => open({ inspect: id }) // over the Timeline: Back returns here
  const confirm = dialogHandle()
  const drop = async () => {
    const id = sel()!.id
    confirm.close()
    await dropNodes(id)
    setSelected(registry.get(log).head)
  }
  onSettled(() => {
    const el = graphEl
    if (!el) return
    const syncView = (force = false) => {
      const top = el.scrollTop
      const bottom = top + (el.clientHeight || 800)
      const cur = untrack(viewRange)
      if (!force && top >= cur.minY + HYSTERESIS && bottom <= cur.maxY - HYSTERESIS) return
      setViewRange({ minY: Math.max(0, top - OVERSCAN), maxY: bottom + OVERSCAN })
    }
    const h = untrack(() => all().head)
    const hc = h !== null ? untrack(() => laid().at.get(h)) : undefined
    if (hc) {
      const pos = untrack(() => xy(hc))
      el.scrollTo({
        top: Math.max(0, pos.y + STEP / 2 - el.clientHeight / 2),
        left: Math.max(0, pos.x + LANE / 2 - el.clientWidth / 2),
        behavior: "instant",
      })
    }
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
      if (raf !== undefined) cancelAnimationFrame(raf)
      el.removeEventListener("scroll", onScroll)
      ro.disconnect()
    }
  })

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
            <Match when={n().end === "stopped" || n().end === "truncated"}>
              <span class="tag bad h-auto px-1">
                {t(n().end === "stopped" ? "timeline.stopBadge" : "timeline.truncBadge")}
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
      const i = p.c.ids.indexOf(selected()!)
      return Math.max(0, i < 0 ? p.c.ids.indexOf(all().head!) : i)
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
          <Show when={p.c.ids.some(isHead)}>
            <span class="tag solid h-auto px-1">HEAD</span>
          </Show>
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
      <div class={CELL_ROW2}>
        {d()?.input.text || d()?.input.note || excerpt(d()?.text ?? "") || t("timeline.writing")}
      </div>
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
        <section class="pane pipeline graph" aria-label={t("common.timeline")} ref={(el) => (graphEl = el)}>
          <div class="plot" style={{ width: `${geo().width}px`, height: `${geo().height}px` }}>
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
                <>
                  <div
                    class="absolute inline-flex h-[22px] items-center justify-between gap-2 overflow-hidden whitespace-nowrap border-0 border-b-[length:var(--hairline)] border-solid border-b-line px-half font-mono text-caption text-ink-2 data-[active]:border-b-line-strong data-[active]:font-semibold data-[active]:text-ink"
                    data-active={th().root !== null && onLine().has(th().root!) ? "" : undefined}
                    style={{
                      left: `${RULER + PAD}px`,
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
                  <For
                    each={(() => {
                      const { minY, maxY } = viewRange()
                      const base = geo().threads[i()].rows
                      const start = Math.max(0, Math.floor((minY - base) / STEP))
                      const end = Math.min(th().rows - 1, Math.ceil((maxY - base) / STEP))
                      return end < start ? [] : Array.from({ length: end - start + 1 }, (_, k) => start + k)
                    })()}
                    keyed={false}
                  >
                    {(r) => (
                      <span
                        class="absolute left-0 flex h-[46px] w-10 items-center justify-center font-mono text-caption text-ink-3 data-[lit]:font-semibold data-[lit]:text-ink-2"
                        data-lit={line()[0]?.id === th().root && r() < line().length ? "" : undefined}
                        style={{ top: `${geo().threads[i()].rows + r() * STEP}px` }}
                      >
                        T{r() + 1}
                      </span>
                    )}
                  </For>
                </>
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
        </section>
        <section class="pane node" aria-label={t("common.node")} data-selectable>
          <Show when={sel()} fallback={<p class="dim">{t("timeline.noneSelected")}</p>}>
            {(n) => (
              <>
                <div class="flex flex-col gap-2 border-0 border-b-[length:var(--hairline)] border-solid border-b-line pb-3">
                  <div class="flex items-center justify-between gap-2">
                    <h2 class="m-0 inline-flex items-center gap-2 text-heading font-semibold text-ink">
                      {t("common.turnN", { n: depth(n().id) })} <span class="v">#{n().id}</span>
                      <Show when={isHead(n().id)}>
                        <span class="tag solid">HEAD</span>
                      </Show>
                      <Show when={!isHead(n().id) && onLine().has(n().id)}>
                        <span class="tag ok">{t("timeline.onLine")}</span>
                      </Show>
                      <Show when={n().end === "stopped" || n().end === "truncated"}>
                        <span class="tag bad">{t(n().end === "stopped" ? "common.stopped" : "common.truncated")}</span>
                      </Show>
                    </h2>
                    <span class="acts inline-flex items-center gap-1">
                      <Show
                        when={all().head !== target()}
                        fallback={
                          <span class="px-1 font-mono text-caption text-ink-3">
                            {t("timeline.atNode", { id: target() ?? "" })}
                          </span>
                        }
                      >
                        <button
                          type="button"
                          class="inline-flex h-7 items-center gap-1 rounded-pill bg-ink px-3 font-mono text-caption font-semibold text-surface-1 [&_svg]:size-[13px]"
                          disabled={busy()}
                          onClick={() => checkout(n().id)}
                        >
                          <Checkout aria-hidden="true" />
                          {t("timeline.checkoutNode", { id: target() ?? "" })}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                        aria-label={t("timeline.openInReader")}
                        disabled={busy() && !onLine().has(n().id)}
                        onClick={() => openInReader(n().id)}
                      >
                        <Chat />
                      </button>
                      <button
                        type="button"
                        class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                        aria-label={t("side.inspector")}
                        onClick={() => inspect(n().id)}
                      >
                        <Probe />
                      </button>
                      <button
                        type="button"
                        class="icon size-7 text-ink-2 [&_svg]:size-[15px]"
                        aria-label={t("promptTree.afterNode")}
                        title={t("promptTree.afterNode")}
                        onClick={() => previewFromPlay({ nodeId: n().id })}
                      >
                        <Stack aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        class="icon size-7 text-ink-2 [&_svg]:size-[15px] hover:enabled:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] hover:enabled:text-danger active:enabled:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] active:enabled:text-danger"
                        aria-label={t("timeline.dropSubtree")}
                        disabled={busy()}
                        onClick={() => void confirm.open()}
                      >
                        <Trash />
                      </button>
                    </span>
                  </div>
                  <div class="flex flex-wrap items-center gap-1 font-mono text-caption text-ink-3 [&>span+span]:before:content-['·_']">
                    <Show when={n().parent !== null}>
                      <span>
                        {t("timeline.parent")} <b class="font-semibold text-ink-2">#{n().parent}</b>
                      </span>
                    </Show>
                    <Show when={n().sibling || vs().list.length > 1}>
                      <span class="inline-flex items-center gap-half">
                        <SiblingKind of={n().sibling} />
                        <Show when={vs().list.length > 1}>
                          {vs().index + 1}/{vs().list.length}
                        </Show>
                      </span>
                    </Show>
                    <Show when={heading(view()?.heading, n(), all())}>{(h) => <span>{h()}</span>}</Show>
                    <span>
                      {t("timeline.belowN", { n: L.below(all(), n().id) })}
                      <Show when={target() !== n().id}> {t("timeline.leafN", { id: target() ?? "" })}</Show>
                    </span>
                  </div>
                </div>
                {/* the turn's versions, over what is read: picking one changes everything under it. A row is told from
                    the others by its reply, from the sentence where they part; by its line too where the lines differ */}
                <Show when={vs().list.length > 1}>
                  <div class="flex max-h-64 flex-none flex-col gap-half overflow-y-auto overscroll-contain [scrollbar-width:thin]">
                    <For each={vs().list} keyed={(s) => s.id}>
                      {(s, i) => (
                        <button
                          type="button"
                          class="flex flex-none items-center gap-2 rounded-base px-2 py-1 text-left [font:inherit] [&_svg]:size-[11px] [&>svg]:flex-none text-ink-2 not-aria-[current=true]:hover:bg-alpha-1 hover:text-ink active:bg-alpha-2 active:text-ink aria-[current=true]:bg-alpha-2 aria-[current=true]:text-ink"
                          aria-current={s().id === n().id ? "true" : undefined}
                          onClick={() => setSelected(s().id)}
                        >
                          <span class="v">#{s().id}</span>
                          <SiblingKind of={s().sibling} fallback={<span class="w-[11px] flex-none" />} />
                          <span class="min-w-0 flex-1 truncate text-body">
                            <Show when={vs().varied}>
                              <b class="mr-2 font-semibold">{lineOf(s())}</b>
                            </Show>
                            {told()[i()]}
                          </span>
                          <Show when={s().end === "stopped" || s().end === "truncated"}>
                            <span class="tag bad">
                              {t(s().end === "stopped" ? "common.stopped" : "common.truncated")}
                            </span>
                          </Show>
                          <Show when={isHead(s().id)}>
                            <span class="tag solid">HEAD</span>
                          </Show>
                          <Show when={L.below(all(), s().id)}>
                            {(k) => <span class="font-mono text-ink-3">+{k()}</span>}
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                {/* the reader's line block (App.tsx Said), without its actions: this page is a view */}
                <Show when={lineOf(n())} fallback={<span class="dim">{t("timeline.openingOnly")}</span>}>
                  <div class="spoke">
                    <Show when={n().input.text}>
                      <div class="said">
                        <span class="text">{n().input.text}</span>
                      </div>
                    </Show>
                    <Show when={n().input.note}>
                      <div class="said note">
                        <span class="text">{n().input.note}</span>
                      </div>
                    </Show>
                  </div>
                </Show>
                <div class="flex flex-col gap-[var(--gap-item)] font-prose text-prose leading-prose text-ink">
                  <Prose text={prose(n())} />
                </div>
              </>
            )}
          </Show>
        </section>
      </div>
      <Prompt controller={confirm} title={<Show when={sel()}>{(n) => <>{dropAsk(n().id)}</>}</Show>}>
        <div class="row">
          <button type="button" class="btn" onClick={() => confirm.close()}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            class="btn primary danger"
            disabled={busy()}
            data-agent-confirm={sel() ? dropAsk(sel()!.id) : ""}
            onClick={() => void drop()}
          >
            {t("common.delete")}
          </button>
        </div>
      </Prompt>
    </div>
  )
}
