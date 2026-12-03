// The Timeline: the session's log tree as a page over the reader, the Inspector's sibling (ported from
// docs/timeline-prototype.html against docs/timeline-prototype-brief.md). Every branch and version as a
// station on a rail: a knot on the line, two lines of text beside it; src/lanes.ts places them and never reads head,
// so head, the reading line and the draft are highlights over a picture that holds still. Two steps: a tap selects a
// station and the right pane shows it (where a checkout would land, what is below it, its versions); the pane's
// actions are Checkout, Open in reader, Inspect and Drop subtree. The phone shows one pane at a time (Timeline |
// Node); Escape returns to the story. The page reuses the Inspect page's chrome (.inspect: top bar, panes, section
// heads, pills); timeline.css adds the rail and the node pane's own pieces. No boxes: the rail, the knots and the
// weight of the ink say what is where; only the selected station sits on a surface.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { read } from "./bridge.ts"
import { dialogHandle, Prompt } from "./controls.tsx"
import { Back, Chat, Checkout, Probe, Stack, Trash } from "./icons.tsx"
import { type Cell, DRAFT, layout } from "./lanes.ts"
import { plain, Prose } from "./prose.tsx"
import { SiblingKind } from "./readings.tsx"
import { apart, heading, lineOf, sceneOf, versions } from "./record.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { close, open } from "./pages.ts"
import { card, draft, draftParent, type Id, log, path, prose, registry, working } from "./store.ts"
import { turn } from "./turn.ts"
import { dropNodes } from "./wire.ts"
import { t } from "./i18n.ts"

// px: a station's width (its height is the CSS's), the gap between lanes, the row step, the turn ruler, the padding, a thread's
// band, and where the knot sits in the station
const LANE = 136
const GAP = 10
const STEP = 70
const RULER = 40
const PAD = 10
const BAND = 32
const THREAD_GAP = 14
const KNOT = { x: 7, y: 14 }

const textOf = (n: Node) => lineOf(n) || plain(prose(n))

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
  const laid = createMemo(() => {
    return layout(all(), lineOf, parent())
  })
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
  const isHead = (id: Id) => all().head === id
  const isTarget = (id: Id) => target() === id && selected() !== id && !isHead(id)
  const lit = (c: Cell) => c.ids.length > 0 && c.ids.some((i) => onLine().has(i))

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
    document
      .querySelector(".timeline .cell[aria-current='true']")
      ?.scrollIntoView({ block: "center", inline: "nearest" })
  })

  const Single = (p: { c: Cell; id: Id }) => {
    const n = () => node(p.id)!
    return (
      <button
        type="button"
        class={{ cell: true, lit: onLine().has(p.id), selected: selected() === p.id }}
        style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
        aria-current={isHead(p.id) ? "true" : undefined}
        aria-label={t("timeline.cellLabel", { n: p.c.row + 1, id: p.id })}
        onClick={() => setSelected(p.id)}
      >
        <div class="row1">
          <span class="nid">#{p.id}</span>
          <Show when={n().sibling}>
            <span class="how">
              <SiblingKind of={n().sibling} />
            </span>
          </Show>
          <span class="where">{sceneOf(view()?.heading, all(), n()) ?? ""}</span>
          <Switch>
            <Match when={isHead(p.id)}>
              <span class="badge head">HEAD</span>
            </Match>
            <Match when={isTarget(p.id)}>
              <span class="badge target">→leaf</span>
            </Match>
            <Match when={n().end === "stopped"}>
              <span class="badge stop">{t("timeline.stopBadge")}</span>
            </Match>
            <Match when={n().end === "truncated"}>
              <span class="badge stop">{t("timeline.truncBadge")}</span>
            </Match>
          </Switch>
        </div>
        <div class="row2">
          <Show when={n().input.note && n().input.text}>
            <span class="pill">{t("timeline.notePill")}</span>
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
        class={{ cell: true, lit: lit(p.c), selected: p.c.ids.includes(selected()!) }}
        style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
        aria-current={p.c.ids.some(isHead) ? "true" : undefined}
        aria-label={t("timeline.clusterLabel", { n: p.c.row + 1, k: p.c.ids.length })}
        onClick={() => setSelected(shown().id)}
      >
        <div class="row1">
          <span class="nid">#{shown().id}</span>
          <span class="of">
            {at() + 1}/{p.c.ids.length}
          </span>
          <span class="where" />
          <Show when={p.c.ids.some(isHead)}>
            <span class="badge head">HEAD</span>
          </Show>
        </div>
        <div class="row2">{textOf(shown())}</div>
      </button>
    )
  }
  const DraftCell = (p: { c: Cell }) => (
    <div
      class="cell draft"
      style={{ left: `${xy(p.c).x}px`, top: `${xy(p.c).y}px`, width: `${LANE}px` }}
      aria-label={t("timeline.draftLabel")}
    >
      <div class="row1">
        <span class="nid">{t("common.draft")}</span>
        <span class="where">{p.c.parent === null ? "root" : `#${p.c.parent}`}</span>
      </div>
      <div class="row2">{d()?.input.text || d()?.input.note || plain(d()?.text ?? "") || t("timeline.writing")}</div>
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
        <span class="seg" role="tablist" aria-label={t("common.view")}>
          <button
            role="tab"
            aria-selected={pane() === "pipeline" ? "true" : "false"}
            onClick={() => setPane("pipeline")}
          >
            {t("common.timeline")}
          </button>
          <button role="tab" aria-selected={pane() === "node" ? "true" : "false"} onClick={() => setPane("node")}>
            {t("common.node")} <span class="v">{selected() === null ? "—" : `#${selected()}`}</span>
          </button>
        </span>
      </header>
      <div class="cols">
        <section class="pane pipeline graph" aria-label={t("common.timeline")}>
          <div class="plot" style={{ width: `${geo().width}px`, height: `${geo().height}px` }}>
            <svg width={geo().width} height={geo().height} aria-hidden="true">
              {/* each station: the rail up to its parent's knot (an elbow into a new lane just above the child), then its knot */}
              <For each={laid().cells} keyed={(c) => c.ids.join()}>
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
                            <circle class="ring" r={6.5} />
                            <circle class="dot lit" r={3.5} />
                          </Match>
                          <Match when={c().ids.some(isTarget)}>
                            <circle class="ring target" r={6} />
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
                    class={{ band: true, active: th().root !== null && onLine().has(th().root!) }}
                    style={{
                      left: `${RULER + PAD}px`,
                      top: `${geo().threads[i()].top}px`,
                      width: `${Math.max(260, th().lanes * (LANE + GAP) - GAP)}px`,
                    }}
                  >
                    <span>{th().root === null ? t("common.draft") : `#${th().root}`}</span>
                    <Show when={th().root !== null && heading(view()?.heading, node(th().root!)!, all())}>
                      {(h) => <span class="title">{h()}</span>}
                    </Show>
                    <span class="dim">
                      {t("timeline.nodesN", { n: th().root === null ? 1 : L.below(all(), th().root!) + 1 })}
                    </span>
                  </div>
                  <For each={Array.from({ length: th().rows }, (_, r) => r)} keyed={false}>
                    {(r) => (
                      <span
                        class={{ tick: true, lit: line()[0]?.id === th().root && r() < line().length }}
                        style={{ top: `${geo().threads[i()].rows + r() * STEP}px` }}
                      >
                        T{r() + 1}
                      </span>
                    )}
                  </For>
                </>
              )}
            </For>
            <For each={laid().cells} keyed={(c) => c.ids.join()}>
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
                <div class="nodehead">
                  <div class="nodebar">
                    <h2>
                      {t("common.turnN", { n: depth(n().id) })} <span class="v">#{n().id}</span>
                      <Show when={isHead(n().id)}>
                        <span class="pill solid">HEAD</span>
                      </Show>
                      <Show when={!isHead(n().id) && onLine().has(n().id)}>
                        <span class="pill ok">{t("timeline.onLine")}</span>
                      </Show>
                      <Show when={n().end === "stopped"}>
                        <span class="pill bad">{t("common.stopped")}</span>
                      </Show>
                      <Show when={n().end === "truncated"}>
                        <span class="pill bad">{t("common.truncated")}</span>
                      </Show>
                    </h2>
                    <span class="acts">
                      <Show
                        when={all().head !== target()}
                        fallback={<span class="at">{t("timeline.atNode", { id: target() ?? "" })}</span>}
                      >
                        <button type="button" class="checkout" disabled={busy()} onClick={() => checkout(n().id)}>
                          <Checkout aria-hidden="true" />
                          {t("timeline.checkoutNode", { id: target() ?? "" })}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="icon"
                        aria-label={t("timeline.openInReader")}
                        disabled={busy() && !onLine().has(n().id)}
                        onClick={() => openInReader(n().id)}
                      >
                        <Chat />
                      </button>
                      <button
                        type="button"
                        class="icon"
                        aria-label={t("side.inspector")}
                        onClick={() => inspect(n().id)}
                      >
                        <Probe />
                      </button>
                      <button
                        type="button"
                        class="icon"
                        aria-label={t("promptTree.afterNode")}
                        title={t("promptTree.afterNode")}
                        onClick={() => previewFromPlay({ nodeId: n().id })}
                      >
                        <Stack aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        class="icon danger"
                        aria-label={t("timeline.dropSubtree")}
                        disabled={busy()}
                        onClick={() => void confirm.open()}
                      >
                        <Trash />
                      </button>
                    </span>
                  </div>
                  <div class="facts">
                    <Show when={n().parent !== null}>
                      <span>
                        {t("timeline.parent")} <b>#{n().parent}</b>
                      </span>
                    </Show>
                    <Show when={n().sibling || vs().list.length > 1}>
                      <span class="kind">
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
                  <div class="vlist">
                    <For each={vs().list} keyed={(s) => s.id}>
                      {(s, i) => (
                        <button
                          type="button"
                          class="vrow"
                          aria-current={s().id === n().id ? "true" : undefined}
                          onClick={() => setSelected(s().id)}
                        >
                          <span class="v">#{s().id}</span>
                          <SiblingKind of={s().sibling} fallback={<span />} />
                          <span class="text">
                            <Show when={vs().varied}>
                              <b>{lineOf(s())}</b>
                            </Show>
                            {told()[i()]}
                          </span>
                          <Show when={s().end === "stopped"}>
                            <span class="pill bad">{t("common.stopped")}</span>
                          </Show>
                          <Show when={s().end === "truncated"}>
                            <span class="pill bad">{t("common.truncated")}</span>
                          </Show>
                          <Show when={isHead(s().id)}>
                            <span class="badge head">HEAD</span>
                          </Show>
                          <Show when={L.below(all(), s().id)}>{(k) => <span class="meta">+{k()}</span>}</Show>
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
                <div class="prose">
                  <Prose text={prose(n())} />
                </div>
              </>
            )}
          </Show>
        </section>
      </div>
      <Prompt controller={confirm} title={<Show when={sel()}>{(n) => <>{dropAsk(n().id)}</>}</Show>}>
        <div class="row">
          <button type="button" class="chip state" onClick={() => confirm.close()}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            class="chip danger"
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
