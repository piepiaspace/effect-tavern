import { ViewBlock } from "./view-shell.tsx"
import { viewApplies, viewMount, type CompiledView } from "@effect-tavern/runtime/src/view-shell.ts"
import type { CardView } from "./store.ts"
import { AsyncView } from "./async-view.tsx"
// The Record's pieces: one renderer per reading element (src/record.ts projects them; this file only draws), the
// full-page sheet they sit in on the phone, the sibling actions a turn's row holds, the Status
// table, and the 读数 page they make up. The reader (App.tsx) and the inspector (inspector.tsx) draw with these.
import type { Shape } from "@effect-tavern/runtime/src/product.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { type ComponentProps, createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { coarse, openingFocus, wide } from "./viewport.ts"
import { read } from "./bridge.ts"
import { Button } from "@ui-sdk/solid/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/solid/dialog"
import { createMenuController, Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu"
import { type DialogHandle, dialogHandle } from "./controls.tsx"
import { Back, Change, Close, Clue, Die, Edit, Guarded, More, Record, Reword, Swipe, Warning } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { activePortraits, illustrationTheaterIds } from "./media.ts"
import { close } from "./pages.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import {
  demandable,
  fresh,
  hasReadings,
  heading,
  kindOf,
  marked,
  record,
  status,
  theater,
  whens,
  type Declared,
  type Element,
} from "./record.ts"
import {
  card,
  childrenByParent,
  dismiss,
  editing,
  error,
  type Id,
  isDemanded,
  isErrorNode,
  isSettlingNode,
  isUnsettledHead,
  latest,
  log,
  path,
  registry,
  stage,
  stageNames,
  storyCard,
  working,
} from "./store.ts"
import { turn } from "./turn.ts"
import { TurnStatus } from "./turn-status.tsx"
import { fetchContext, fetchDetail } from "./wire.ts"
import { type Key, t } from "./i18n.ts"
import { connectionCodes } from "@effect-tavern/provider/src/fault.ts"
import type { Failure } from "@effect-tavern/runtime/src/projection.ts"
import { failureText } from "./failure.ts"

/** The button into the Settings section a failure's next step is in. */
const Go = (props: { to: Section }) => (
  <button type="button" class="go" onClick={() => openSettings(props.to)}>
    {t(props.to === "routing" ? "app.goDefaultModel" : "app.goProviders")}
  </button>
)
export const Failed = (props: { error: Failure }) => (
  <Switch
    fallback={
      <span class="failure-raw" data-selectable>
        {failureText(props.error)}
      </span>
    }
  >
    <Match when={props.error.code === "no-model"}>
      <Go to="routing" />
    </Match>
    <Match when={props.error.code !== undefined && Object.hasOwn(connectionCodes, props.error.code)}>
      <Go to="providers" />
    </Match>
  </Switch>
)

export const StageFailure = (props: { code: string | undefined }) => (
  <Show
    when={props.code === "upstream"}
    fallback={<Failed error={{ code: props.code ?? "internal", message: t("app.stageInternalFailure") }} />}
  >
    {t("app.stageUpstreamFailure")}
  </Show>
)

const pct = (x: number) => `${Math.round(x * 100)}%`

/** Which sibling action made a version (GLOSSARY sibling: swipe / reword / edit, and the pipeline's own rewrite when
 *  check found the first draft broke a rule), as its icon; a plain act draws the fallback (nothing unless given). The
 *  reader's version list and the Timeline draw with it. */
export const SiblingKind = (props: { of: Node["sibling"]; class?: string; fallback?: JSX.Element }) => (
  <Switch fallback={props.fallback}>
    <Match when={props.of === "swipe"}>
      <Swipe class={props.class} aria-label={t("common.swipe")} />
    </Match>
    <Match when={props.of === "reword"}>
      <Reword class={props.class} aria-label={t("common.reword")} />
    </Match>
    <Match when={props.of === "edit"}>
      <Edit class={props.class} aria-label={t("common.edit")} />
    </Match>
    <Match when={props.of === "rewrite"}>
      <Guarded class={props.class} aria-label={t("common.rewrite")} />
    </Match>
  </Switch>
)

/** A structured answer as key → value rows; nested values as JSON. */
export const KeyValues = (props: { of: Record<string, unknown> }) => (
  <dl class="kv">
    <For each={Object.entries(props.of)} keyed={([k]) => k}>
      {(e) => (
        <>
          <dt>{e()[0]}</dt>
          <dd>{typeof e()[1] === "string" ? (e()[1] as string) : JSON.stringify(e()[1], null, 2)}</dd>
        </>
      )}
    </For>
  </dl>
)
/** A product's value by its declared shape (src/product.ts): a list as items, a table as rows, a record as key →
 *  value with its nested shapes, text as a line. The Record and the Inspector draw with it. */
export const Shaped = (props: { shape: Shape; value: unknown }) => {
  const table = () => (props.shape.kind === "table" ? props.shape : undefined)
  const rec = () => (props.shape.kind === "record" ? props.shape : undefined)
  const cell = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v))
  return (
    <Switch fallback={<p class="val">{cell(props.value)}</p>}>
      <Match when={props.shape.kind === "list"}>
        <Show
          when={((props.value as unknown[] | undefined) ?? []).length}
          fallback={<p class="dim">{t("readings.none")}</p>}
        >
          <ul class="items">
            <For each={props.value as unknown[]} keyed={false}>
              {(v) => <li>{cell(v())}</li>}
            </For>
          </ul>
        </Show>
      </Match>
      <Match when={table()}>
        {(tbl) => (
          <Show
            when={((props.value as unknown[] | undefined) ?? []).length}
            fallback={<p class="dim">{t("readings.none")}</p>}
          >
            <table class="rows">
              <thead>
                <tr>
                  <For each={tbl().columns} keyed={(c) => c.key}>
                    {(c) => <th>{c().key}</th>}
                  </For>
                </tr>
              </thead>
              <tbody>
                <For each={(props.value as Record<string, unknown>[] | undefined) ?? []} keyed={false}>
                  {(r) => (
                    <tr>
                      <For each={tbl().columns} keyed={(c) => c.key}>
                        {(c) => <td>{cell(r()[c().key])}</td>}
                      </For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </Show>
        )}
      </Match>
      <Match when={rec()}>
        {(r) => (
          <dl class="kv">
            <For
              each={r().keys.filter((k) => (props.value as Record<string, unknown> | undefined)?.[k.key] !== undefined)}
              keyed={(k) => k.key}
            >
              {(k) => (
                <>
                  <dt>{k().key}</dt>
                  <dd>
                    <Show
                      when={"shape" in k() ? (k() as { shape: Shape }).shape : undefined}
                      fallback={cell((props.value as Record<string, unknown> | undefined)?.[k().key])}
                    >
                      {(sh) => (
                        <Shaped shape={sh()} value={(props.value as Record<string, unknown> | undefined)?.[k().key]} />
                      )}
                    </Show>
                  </dd>
                </>
              )}
            </For>
          </dl>
        )}
      </Match>
    </Switch>
  )
}

const changeLabel = (kind: "insert" | "patch" | "remove" | "replace") => {
  switch (kind) {
    case "insert":
      return t("readings.insert")
    case "patch":
      return t("readings.patch")
    case "remove":
      return t("readings.remove")
    case "replace":
      return t("readings.replace")
  }
}

const postStages = ["check", "polish", "record", "theater", "passage"] as const
const stageLabel = (stage: (typeof postStages)[number]) =>
  t(stage === "theater" ? "readings.aside" : stage === "passage" ? "readings.passage" : stageNames[stage])

export const Settlement = (props: { node: Node }) => {
  const busy = read(working)
  const byParent = read(childrenByParent)
  return (
    <For each={postStages}>
      {(stage) => (
        <Show
          when={
            props.node.stages?.[stage]?.status === "failed" &&
            (stage !== "passage" || !byParent().get(props.node.id)?.length)
          }
        >
          <aside class="settlement">
            <Warning aria-hidden="true" />
            <div class="body">
              <p>{stageLabel(stage)}</p>
              <p class="detail">
                <StageFailure code={props.node.stages?.[stage]?.code} />
              </p>
            </div>
            <div class="btns hrow">
              <button
                type="button"
                class="btn sm"
                disabled={busy()}
                aria-label={t("readings.retryStage", { stage: stageLabel(stage) })}
                onClick={() => turn.runStage(props.node.id, stage)}
              >
                {t("common.retry")}
              </button>
              <button
                type="button"
                class="btn sm"
                disabled={busy()}
                aria-label={t("readings.skipStage", { stage: stageLabel(stage) })}
                onClick={() => turn.skipStage(props.node.id, stage)}
              >
                {t("readings.skip")}
              </button>
            </div>
          </aside>
        </Show>
      )}
    </For>
  )
}

const StageMenuPopup = (props: {
  node: Node
  n: number
  check: boolean
  polish: boolean
  record: boolean
  autoOpen?: boolean
}) => {
  const ctrl = createMenuController()
  onSettled(() => {
    if (props.autoOpen) void ctrl.open()
  })
  return (
    <Menu
      controller={ctrl}
      presentation="auto"
      onAction={(id) => {
        if (id === "restore") turn.skipStage(props.node.id, "polish")
        if (id === "check" || id === "polish" || id === "record") turn.runStage(props.node.id, id)
      }}
    >
      <MenuTrigger class="icon" aria-label={t("readings.stagesOf", { n: props.n })}>
        <More />
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align="end" sideOffset={4}>
        <Show when={props.check}>
          <MenuItem class="item" value="check">
            {t("readings.recheck")}
          </MenuItem>
        </Show>
        <Show when={props.polish}>
          <MenuItem class="item" value="polish">
            {t("readings.repolish")}
          </MenuItem>
        </Show>
        <Show when={props.node.canUnpolish}>
          <MenuItem class="item" value="restore">
            {t("readings.restoreProse")}
          </MenuItem>
        </Show>
        <Show when={props.record}>
          <MenuItem class="item" value="record">
            {t("readings.recalculate")}
          </MenuItem>
        </Show>
      </MenuContent>
    </Menu>
  )
}

export const StageMenu = (props: { node: Node; n: number; lazy?: boolean }) => {
  const busy = read(working)
  const [armed, setArmed] = createSignal(false)
  const check = () => props.node.hasOpportunities || !!storyCard.current?.guard || !!props.node.stages?.check
  const polish = () =>
    props.node.canUnpolish ||
    !!props.node.stages?.polish ||
    !!storyCard.current?.layer.lexicon?.some((e) => e.enabled !== false)
  const record = () =>
    !!props.node.stages?.record ||
    !!storyCard.current?.rules?.readouts?.length ||
    !!storyCard.current?.layer.products.some((p) => p.on && p.role !== "theater" && p.trigger !== "demand")
  return (
    <Show
      when={
        !busy() &&
        (props.node.input.text || props.node.input.note || props.node.input.invoke?.length) &&
        (check() || polish() || record())
      }
    >
      <Show when={isUnsettledHead(props.node.id)}>
        <button type="button" class="btn ghost sm" onClick={() => turn.runStage(props.node.id, "record")}>
          {t("readings.settleTurn")}
        </button>
      </Show>
      <Show
        when={!props.lazy || armed()}
        fallback={
          <button
            type="button"
            class="icon"
            aria-label={t("readings.stagesOf", { n: props.n })}
            aria-haspopup="menu"
            aria-expanded="false"
            onClick={() => setArmed(true)}
          >
            <More />
          </button>
        }
      >
        <StageMenuPopup
          node={props.node}
          n={props.n}
          check={check()}
          polish={polish()}
          record={record()}
          autoOpen={armed()}
        />
      </Show>
    </Show>
  )
}

type El<K extends Element["kind"]> = Extract<Element, { kind: K }>
const is = <K extends Element["kind"]>(el: Element, kind: K): El<K> | undefined =>
  el.kind === kind ? (el as El<K>) : undefined

export const Reading = (props: { el: Element }) => (
  <Switch>
    <Match when={is(props.el, "steps")}>
      {(el) => (
        <div class="steps" role="img" aria-label={`${el().label}: ${el().options[el().now]}`}>
          <div class="row">
            <span class="label">{el().label}</span>
          </div>
          <div class="track">
            <For each={el().options} keyed={false}>
              {(_, i) => <i data-reached={i <= el().now} data-new={i > el().was && i <= el().now} />}
            </For>
          </div>
          <div class="names">
            <For each={el().options}>
              {(o, i) => (
                <Show when={i() === el().now} fallback={<span>{o}</span>}>
                  <b>{o}</b>
                </Show>
              )}
            </For>
          </div>
        </div>
      )}
    </Match>
    <Match when={is(props.el, "meter")}>
      {(el) => {
        // Two meters by what the number means (src/record.ts). A gauge is a stock: ink fills min → now, this turn's
        // gain rides past it in ok, a loss leaves the lost stretch in soft danger, each cut is a tick. A scale is a
        // point on an axis: the stages are equal cells like a step track, the stage held is tinted, a dot sits at
        // now within its cell, and this turn's was → now is a stroke in ok / danger. Status and Record draw the same
        // picture; the Record adds the change.
        const lo = () => Math.min(el().was, el().now)
        const hi = () => Math.max(el().was, el().now)
        const gain = () => el().now > el().was
        const loss = () => el().now < el().was
        const at = (x: number) => ((x - el().min) / (el().max - el().min)) * 100
        const cells = createMemo<[number, number][]>(() => {
          const e = el()
          const edges = [e.min, ...e.cuts, e.max]
          const out: [number, number][] = []
          for (let i = 0; i < edges.length - 1; i++) out.push([edges[i], edges[i + 1]])
          return out
        })
        // the cell holding now: lower edge in, upper edge out, but the last cell takes max
        const activeCell = createMemo(() => {
          const list = cells()
          const x = el().now
          const idx = list.findIndex(([a, b], i) => x >= a && (x < b || i === list.length - 1))
          return Math.max(0, idx)
        })
        const within = (x: number, [a, b]: [number, number]) => ((x - a) / (b - a)) * 100
        // the numbers under the track: a gauge's at their place on the axis, a scale's at the cell boundaries
        const marks = createMemo(() => {
          const e = el()
          const len = cells().length
          return e.cuts.map((c, i) => ({ c, left: e.scale ? ((i + 1) / len) * 100 : at(c) }))
        })
        return (
          <div
            class={{ meter: true, scale: el().scale, gauge: !el().scale }}
            role="meter"
            aria-valuemin={el().min}
            aria-valuemax={el().max}
            aria-valuenow={el().now}
            aria-label={el().label}
          >
            <div class="row">
              <span class="label">{el().label}</span>
              <span class="num hrow-inline">
                <Show when={el().was !== el().now}>
                  {el().was} <Change aria-hidden="true" />
                </Show>
                {el().now}
                <Show when={!el().scale}> / {el().max}</Show>
              </span>
            </div>
            <Show
              when={el().scale}
              fallback={
                <div class="track">
                  <i class="fill" style={{ width: `${at(gain() ? el().was : el().now)}%` }} />
                  <Show when={el().was !== el().now}>
                    <i
                      class="delta"
                      data-gain={gain()}
                      data-loss={loss()}
                      style={{ left: `${at(lo())}%`, width: `${at(hi()) - at(lo())}%` }}
                    />
                  </Show>
                  <For each={el().cuts}>{(c) => <i class="tick" style={{ left: `${at(c)}%` }} />}</For>
                </div>
              }
            >
              <div class="track">
                <For each={cells()} keyed={([a, b]) => `${a}:${b}`}>
                  {(cell, i) => (
                    <span class="cell" data-here={i() === activeCell()}>
                      <Show when={el().was !== el().now && hi() > cell()[0] && lo() < cell()[1]}>
                        <i
                          class="stroke"
                          data-gain={gain()}
                          data-loss={loss()}
                          style={{
                            left: `${within(Math.max(lo(), cell()[0]), cell())}%`,
                            width: `${within(Math.min(hi(), cell()[1]), cell()) - within(Math.max(lo(), cell()[0]), cell())}%`,
                          }}
                        />
                      </Show>
                      <Show when={i() === activeCell()}>
                        <i
                          class="dot"
                          data-gain={gain()}
                          data-loss={loss()}
                          style={{ left: `${within(el().now, cell())}%` }}
                        />
                      </Show>
                    </span>
                  )}
                </For>
              </div>
            </Show>
            <Show when={el().cuts.length}>
              <div class="marks">
                <For each={marks()} keyed={(m) => m.c}>
                  {(m) => <span style={{ left: `${m().left}%` }}>{m().c}</span>}
                </For>
              </div>
            </Show>
          </div>
        )
      }}
    </Match>
    <Match when={is(props.el, "value")}>
      {(el) => (
        <div class="row value">
          <span class="label">{el().label}</span>
          <span class="num hrow-inline">
            <Show when={el().was !== el().now}>
              {String(el().was)} <Change aria-hidden="true" />
            </Show>
            {String(el().now)}
          </span>
        </div>
      )}
    </Match>
    <Match when={is(props.el, "check")}>
      {(el) => (
        <div
          class="check"
          role="img"
          aria-label={`${el().check.action}: ${el().check.hit ? t("readings.hit") : t("readings.miss")}, ${pct(el().check.chance)}`}
        >
          <div class="row">
            <Die aria-hidden="true" />
            <span class="label">{el().check.action}</span>
            <span class="badge" data-hit={el().check.hit}>
              {el().check.hit ? t("readings.hit") : t("readings.miss")}
            </span>
            <span class="num hrow-inline">{pct(el().check.chance)}</span>
          </div>
          <div class="track">
            <i class="zone" style={{ width: pct(el().check.chance) }} />
            <i class="dot" style={{ left: pct(el().check.roll) }} />
          </div>
        </div>
      )}
    </Match>
    <Match when={is(props.el, "clue")}>
      {(el) => (
        <div class="clue">
          <Clue aria-hidden="true" />
          <p>{el().text}</p>
        </div>
      )}
    </Match>
    <Match when={is(props.el, "product")}>
      {(el) => (
        <div class="product">
          <span class="plabel">
            {el().label} · {changeLabel(el().change)}
          </span>
          <Shaped shape={el().shape} value={el().value} />
        </div>
      )}
    </Match>
  </Switch>
)

export { hasReadings }

/** A reading opens as a draggable sheet on a narrow canvas, a centered dialog on desktop. `fit`: as tall as its
 *  content, not the full-page panel (the reader's play sheet, play-sheet.tsx). */
export const Sheet = (props: {
  controller: DialogHandle
  fit?: boolean
  heading: JSX.Element
  tools?: JSX.Element
  children: JSX.Element
  footer?: JSX.Element
  /** A field the sheet opens on (a CSS selector): not on a touch screen (viewport.ts `openingFocus`). */
  focus?: string
  onOpenChange?: ComponentProps<typeof Dialog>["onOpenChange"]
}) => {
  return (
    <Dialog controller={props.controller} presentation={wide() ? "dialog" : "sheet"} onOpenChange={props.onOpenChange}>
      <DialogContent class={{ sheet: true, fit: !!props.fit }} initialFocus={openingFocus(props.focus, coarse())}>
        <header>
          <DialogTitle>{props.heading}</DialogTitle>
          {props.tools}
          <DialogClose class="icon" aria-label={t("common.close")}>
            <Close />
          </DialogClose>
        </header>
        {props.children}
        {props.footer}
      </DialogContent>
    </Dialog>
  )
}

/** A turn's readings: what it changed and produced (src/record.ts). */
const RecordBody = (props: { node: Node }) => {
  const detail = createMemo(() => fetchDetail(props.node.id))
  const view = () => storyCard.current
  // equal by content: the projection is fresh each run (the log or the card view changed), and an unchanged Record
  // must not re-run its rows ([UNSTABLE_MEMO_OUTPUT] under the diagnostics when the card view is read again)
  const els = createMemo(
    () => {
      const r = view()?.rules
      return r ? record(r, detail(), view()?.layer?.products, whens(view())) : []
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )
  return (
    <div class="record" data-selectable>
      {/* by index: the memo yields fresh, equal elements whenever the log changes; rows update in place */}
      <For each={els()} keyed={false}>
        {(el) => <Reading el={el()} />}
      </For>
    </div>
  )
}

const TurnRecord = (props: { node: Node }) => (
  <AsyncView>
    <RecordBody node={props.node} />
  </AsyncView>
)

/** The sibling actions on a node: Swipe (the turn again, dice and all), Reword (the same turn from narrate, keeping
 *  this turn's lookup, rolls and director brief) and Edit (the prose editable in place, App.tsx `Editor`). Three icons
 *  at the end of the row under each turn's prose (App.tsx `Section`'s footer, after the Record pill and the version
 *  count), shown the way the line's bubble shows its own (reader.css). 小剧场 is not one of them (`Demand`). */
export const Rewrite = (props: {
  rerun: boolean // the turn has an input to run the narrator from again; an opening has not, only Edit shows
  node: Id
}) => {
  const busy = read(working)
  return (
    <Show when={!busy()}>
      <span class="spacer" />
      <span class="acts" role="toolbar" aria-label={t("readings.turnActions")}>
        <Show when={props.rerun}>
          <button type="button" class="icon" aria-label={t("common.swipe")} onClick={() => turn.swipe(props.node)}>
            <Swipe />
          </button>
          <button type="button" class="icon" aria-label={t("common.reword")} onClick={() => turn.reword(props.node)}>
            <Reword />
          </button>
        </Show>
        <button
          type="button"
          class="icon"
          aria-label={t("common.edit")}
          // the editor opens on the prose in place (App.tsx `Editor`); a second press closes it
          onClick={() => registry.set(editing, registry.get(editing) === props.node ? null : props.node)}
        >
          <Edit />
        </button>
      </span>
    </Show>
  )
}

/** 小剧场 in a turn's row, beside the Record pill: a menu of the theater products the node can still be asked for (the
 *  `demand` action: one record call over the node's scene, the answer kept on the node, no turn), named by the card;
 *  nothing to ask for, no button. Not a sibling action (the demand runs no narrate). A failed demand has no draft to
 *  carry its ghost: the reason shows after the menu in the row of the node that asked (store.ts `demanded`, set by the
 *  menu and by a theater block's dice alike), until the next action clears it. */
const DemandMenu = (props: {
  node: Node
  n: number
  demands: readonly { value: Declared["id"]; label: string }[]
  busy: boolean
  autoOpen?: boolean
}) => {
  const ctrl = createMenuController()
  onSettled(() => {
    if (props.autoOpen) void ctrl.open()
  })
  return (
    <Menu
      controller={ctrl}
      presentation="auto"
      onAction={(id) => {
        dismiss()
        const chosen = props.demands.find((product) => product.value === id)
        if (chosen) turn.demand(props.node.id, chosen.value)
      }}
    >
      <MenuTrigger class="btn" disabled={props.busy} aria-label={t("readings.asideOf", { n: props.n })}>
        {t("readings.aside")}
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align="start" sideOffset={4}>
        <For each={props.demands} keyed={(o) => o.value}>
          {(o) => (
            <MenuItem value={o().value} class="item">
              <span class="name">
                <span class="text">{o().label}</span>
              </span>
            </MenuItem>
          )}
        </For>
      </MenuContent>
    </Menu>
  )
}

export const Demand = (props: { node: Node; n: number; consumedIds?: ReadonlySet<string>; lazy?: boolean }) => {
  const view = () => storyCard.current
  const busy = read(working)
  const failed = read(error)
  const [armed, setArmed] = createSignal(false)
  const demands = () =>
    demandable(view()?.layer?.products ?? [], props.node, view()?.media, view()?.catalogs, props.consumedIds)
  return (
    <>
      <Show when={demands().length}>
        <Show
          when={!props.lazy || armed()}
          fallback={
            <button
              type="button"
              class="btn"
              disabled={busy()}
              aria-label={t("readings.asideOf", { n: props.n })}
              aria-haspopup="menu"
              aria-expanded="false"
              onClick={() => setArmed(true)}
            >
              {t("readings.aside")}
            </button>
          }
        >
          <DemandMenu node={props.node} n={props.n} demands={demands()} busy={busy()} autoOpen={armed()} />
        </Show>
      </Show>
      <Show when={(isDemanded(props.node.id) || isErrorNode(props.node.id)) && failed()}>
        {(f) => (
          <span class="failed">
            <Show when={f().phase}>{(p) => <span class="phase">{t(stageNames[p()])}</span>}</Show>
            <Failed error={f()} />
          </span>
        )}
      </Show>
    </>
  )
}

/** A turn's 小剧场 between its prose and its row: each unconsumed theater product the node has an answer for (on by
 *  default, or demanded), drawn by its shape, with one key that asks for it again (the same id demanded: history.ts
 *  replaces it in place). Custom `ViewShell`s render bare in the column via `StateViews` without this `.product.theater`
 *  wrapper, while their consumed products are skipped here and re-rollable via `Demand`. */
const emptyConsumed: ReadonlySet<string> = new Set()

export const sameViews = (a: readonly CompiledView[], b: readonly CompiledView[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])
export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id))
const consumedProducts = (views: readonly CompiledView[]): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const v of views) {
    for (const id of v.consumes ?? []) ids.add(id)
  }
  return ids.size ? ids : emptyConsumed
}
/** The card's views that apply at a node: no `when`, or its guard held there (`applicableViews`), mounted or not. */
const applicableNodeViews = (view: CardView | null | undefined, node: Node): CompiledView[] =>
  view?.views?.filter((v) => viewApplies(v, node)) ?? []
/** The views mounted on a node: a `latest` one on the last node once `record` settles, a `turn` one where it has data. */
export const eligibleNodeViews = (
  view: CardView | null | undefined,
  node: Node,
  last: boolean,
  settled: boolean,
): CompiledView[] =>
  applicableNodeViews(view, node).filter(
    (v) => viewMount(v, { applies: true, head: last && settled, theater: node.theater }) === undefined,
  )
/** Products the default chrome leaves alone on a node: all an applicable view consumes, mounted there or not (a
 *  `latest` view on history, or on the head until `record` settles), so `.theater` never flashes or sprouts. */
export const claimedNodeProducts = (view: CardView | null | undefined, node: Node): ReadonlySet<string> =>
  consumedProducts(applicableNodeViews(view, node))
export const StateViews = (props: {
  views: readonly CompiledView[]
  view: CardView | null | undefined
  node: Node
  latest: boolean
  context?: Node["latestContext"]
}) => (
  <Show when={props.view}>
    {(cardView) => (
      <For each={props.views} keyed={(v) => v.id}>
        {(v) => (
          <ViewBlock view={v()} card={cardView()} node={props.node} latest={props.latest} context={props.context} />
        )}
      </For>
    )}
  </Show>
)
export const Theater = (props: {
  products: Readonly<Record<string, unknown>>
  consumedIds?: ReadonlySet<string>
  node?: Node
}) => {
  const view = () => storyCard.current
  const busy = read(working)
  const answered = () => {
    const illustIds = illustrationTheaterIds(view()?.media)
    const skip = props.consumedIds
    return theater(view()?.layer?.products ?? []).filter(
      (p) => !illustIds.has(p.id) && !skip?.has(p.id) && props.products[p.id] !== undefined,
    )
  }
  return (
    <For each={answered()} keyed={(p) => p.id}>
      {(p) => (
        <div class="product theater">
          <div class="head">
            <span class="plabel">{p().label ?? p().id}</span>
            <Show when={props.node}>
              {(n) => (
                <span class="acts">
                  <button
                    class="icon"
                    aria-label={t("readings.again")}
                    disabled={busy()}
                    onClick={() => (dismiss(), turn.demand(n().id, p().id))}
                  >
                    <Die />
                  </button>
                </span>
              )}
            </Show>
          </div>
          <Shaped shape={p().shape} value={props.products[p().id]} />
        </div>
      )}
    </For>
  )
}

/** The Record pill under a turn and the sheet it opens: the turn's ledger (record.ts `record`), by the card's heading or
 *  the turn's number. While the turn in flight records this node, the pill pulses with three dots and offers a quiet
 *  skip (the record alone is cut, the turn goes on); an empty settled ledger has nothing to open (`marked`). The turn's
 *  own actions sit in the row beside it (`Demand`, `Rewrite`). */
const RecordModal = (props: { node: Node; n: number; onReady: (dlg: DialogHandle) => void }) => {
  const all = read(log)
  const view = () => storyCard.current
  const dlg = dialogHandle()
  onSettled(() => {
    props.onReady(dlg)
    void dlg.open()
  })
  return (
    <Sheet controller={dlg} heading={heading(view()?.heading, props.node, all()) ?? t("common.turnN", { n: props.n })}>
      <TurnRecord node={props.node} />
    </Sheet>
  )
}

const RecordPill = (props: { node: Node; n: number }) => {
  const [mounted, setMounted] = createSignal(false)
  let dlg: DialogHandle | undefined
  const open = () => {
    if (!mounted()) setMounted(true)
    else void dlg?.open()
  }
  return (
    <>
      <button class="record-pill" aria-label={t("common.record")} onClick={open}>
        <Record aria-hidden="true" />
      </button>
      <Show when={mounted()}>
        <RecordModal node={props.node} n={props.n} onReady={(handle) => (dlg = handle)} />
      </Show>
    </>
  )
}

const SKIP_SETTLE: Record<"check" | "polish" | "record", Key> = {
  check: "readings.skipCheck",
  polish: "readings.skipPolish",
  record: "readings.skipRecord",
}

export const RecordSheet = (props: { node: Node; n: number }) => {
  const activeStage = (): "check" | "polish" | "record" => {
    const s = stage()
    return s === "check" || s === "polish" || s === "record" ? s : "record"
  }
  return (
    <Switch>
      <Match when={isSettlingNode(props.node.id)}>
        <TurnStatus kind={activeStage()} variant="pill" />
        <Button class="btn ghost sm" onClick={() => turn.skipStage(props.node.id, activeStage())}>
          {t(SKIP_SETTLE[activeStage()])}
        </Button>
      </Match>
      <Match when={marked(props.node)}>
        <RecordPill node={props.node} n={props.n} />
      </Match>
    </Switch>
  )
}

// ───────── Status: every field at the last node, grouped, drawn by the same readings the Record uses ─────────
const StatusTable = () => {
  const view = read(card)
  const last = read(latest)
  const current = createMemo(() => {
    view()
    return fetchContext(last()?.node.id ?? null)
  })
  // equal by content, like the Record's: the card view read again must not re-run unchanged rows
  const groups = createMemo(
    () => {
      const r = view()?.rules
      const l = last()
      return r && l ? status(r, current().worldState.fields, whens(view())) : []
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )
  return (
    <div class="record" data-selectable>
      <For each={groups()} keyed={(g) => g.group ?? ""}>
        {(g) => (
          <div class="group">
            <Show when={g().group}>
              <h3>{g().group}</h3>
            </Show>
            <For each={g().items} keyed={(el) => ("path" in el ? el.path : el.kind)}>
              {(el) => <Reading el={el()} />}
            </For>
          </div>
        )}
      </For>
    </div>
  )
}

/** The active world's server projection, fetched only while the readings page is open. */
const World = () => {
  const view = read(card)
  const line = read(path)
  const current = createMemo(() => {
    // Reading the path tracks both checkout and a settlement amendment at the same ID.
    const last = line().at(-1)
    view()
    return fetchContext(last?.id ?? null)
  })
  const now = createMemo(() => {
    const ws = (view()?.layer?.products ?? []).filter((p) => kindOf(p) === "world")
    const v = current().products
    return ws.filter((p) => fresh(v[p.id])).map((p) => ({ p, value: v[p.id] }))
  })
  return (
    <For each={now()} keyed={(x) => x.p.id}>
      {(x) => (
        <section class="world">
          <h2>{x().p.label ?? x().p.id}</h2>
          <div class="product">
            <Shaped shape={x().p.shape} value={x().value} />
          </div>
        </section>
      )}
    </For>
  )
}

const StandingPortraits = () => {
  const portraits = activePortraits
  return (
    <Show when={portraits().length}>
      <section class="portraits">
        <h2>{t("readings.portraits")}</h2>
        <div class="portrait-grid">
          <For each={portraits()} keyed={(p) => p.id}>
            {(p) => (
              <figure class="portrait-card vstack">
                <MediaFrame
                  class="portrait-card-frame"
                  src={p().url}
                  focus={p().focus}
                  aspect={p().aspect}
                  label={p().label}
                  triggerLabel={p().slotLabel ? `${p().slotLabel} · ${p().label}` : p().label}
                  lightboxLabel={p().label}
                  lightbox
                />
                <figcaption class="portrait-card-caption vstack">
                  <span class="portrait-card-slot">{p().slotLabel || p().label}</span>
                  <Show when={p().slotLabel && p().itemLabel && p().itemLabel !== p().slotLabel}>
                    <span class="portrait-card-item">{p().itemLabel}</span>
                  </Show>
                </figcaption>
              </figure>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}

/** 读数, a page over the reader: the world now, the active portraits beside Status and the world products' folded
 *  values (one over the other on a narrow stage). A turn's change is its Record pill's (`RecordSheet`), not this page's. */
export const StatusPage = () => (
  <div class="status-page">
    <header>
      <button type="button" class="icon" aria-label={t("common.backToStory")} onClick={close}>
        <Back />
      </button>
      <h1>{t("side.readings")}</h1>
    </header>
    <div class="status-body vfill">
      <StandingPortraits />
      <div class="still">
        <section class="status">
          <h2>{t("common.status")}</h2>
          <AsyncView>
            <StatusTable />
          </AsyncView>
        </section>
        <AsyncView>
          <World />
        </AsyncView>
      </div>
    </div>
  </div>
)
