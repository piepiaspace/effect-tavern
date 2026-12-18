import { claimedNodeTheaters as runtimeClaimedTheaters } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { card, storyCard } from "./card-view.ts"
import { childrenByParent, isUnsettledHead, latest } from "./reading-line.ts"
import { dismiss } from "./playout.ts"
import {
  editing,
  error,
  type Id,
  isDemanded,
  isErrorNode,
  isSettlingNode,
  log,
  stage,
  stageNames,
  working,
} from "./turn-state.ts"
import { registry } from "./atom.ts"
import { AsyncView } from "./async-view.tsx"
// The Record's pieces: one renderer per reading element (src/record.ts projects them; this file only draws), the
// full-page sheet they sit in on the phone, the sibling actions a turn's row holds, the Status
// table, and the 读数 page they make up. The reader (App.tsx) and the inspector (inspector.tsx) draw with these.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { type ComponentProps, createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { coarse, openingFocus, wide } from "./viewport.ts"
import { read } from "./bridge.ts"
import { Button } from "@ui-sdk/solid/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/solid/dialog"
import { createMenuController, Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu"
import { type DialogHandle, dialogHandle } from "./controls.tsx"
import { copyText } from "./host.ts"
import {
  Aside,
  Back,
  Change,
  Check,
  Close,
  Clue,
  Copy,
  Die,
  Edit,
  More,
  Record,
  Reword,
  Swipe,
  Warning,
} from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { activePortraits, illustrationTheaterIds } from "./media.ts"
import { close } from "./pages.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import { compiledOf } from "./card-state.ts"
import {
  demandable,
  hasReadings,
  heading,
  marked,
  record,
  status,
  theater,
  whens,
  type Declared,
  type Element,
} from "./record.ts"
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

/** The version action shown in the reader and timeline. */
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
type JsonSchema = Readonly<Record<string, unknown>>
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
/** The schema under a key (`properties[key]`) or of a list's items. */
const subSchema = (schema: JsonSchema | undefined, key: string | null): JsonSchema | undefined => {
  const s = key === null ? schema?.items : isRecord(schema?.properties) ? schema.properties[key] : undefined
  return isRecord(s) ? s : undefined
}
/** A key's shown name: its schema's `x-label` (or `title`), else the key. */
const keyLabel = (schema: JsonSchema | undefined, key: string): string => {
  const s = subSchema(schema, key)
  const label = s?.["x-label"] ?? s?.title
  return typeof label === "string" ? label : key
}
const present = (v: unknown) => v !== undefined && v !== null
const cell = (v: unknown) =>
  typeof v === "string"
    ? v
    : typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : present(v)
        ? JSON.stringify(v)
        : ""
const Cell = (props: { value: unknown; schema?: JsonSchema | undefined }) => (
  <Show when={typeof props.value === "object" && props.value !== null} fallback={cell(props.value)}>
    <Value value={props.value} schema={props.schema} />
  </Show>
)
/** A JSON value as a reader reads it, generic over its form and never over a declared shape: text as prose, a list as
 *  items, a list of records as rows, a record as label → value with its nested values drawn the same way. Labels are
 *  the schema's `x-label` where it gives one. The Record, the 小剧场 and the Inspector draw with it. */
export const Value = (props: { value: unknown; schema?: JsonSchema | undefined }) => (
  <Switch fallback={<p class="val">{cell(props.value)}</p>}>
    <Match when={Array.isArray(props.value) ? (props.value as unknown[]) : undefined}>
      {(list) => (
        <Show when={list().length} fallback={<p class="dim">{t("readings.none")}</p>}>
          <Show
            when={list().every(isRecord) ? (list() as Record<string, unknown>[]) : undefined}
            fallback={
              <ul class="items">
                <For each={list()} keyed={false}>
                  {(v) => (
                    <li>
                      <Cell value={v()} schema={subSchema(props.schema, null)} />
                    </li>
                  )}
                </For>
              </ul>
            }
          >
            {(rows) => {
              const items = () => subSchema(props.schema, null)
              const columns = createMemo(() => [...new Set(rows().flatMap((r) => Object.keys(r)))], {
                equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
              })
              return (
                <table class="rows">
                  <thead>
                    <tr>
                      <For each={columns()}>{(k) => <th>{keyLabel(items(), k)}</th>}</For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={rows()} keyed={false}>
                      {(r) => (
                        <tr>
                          <For each={columns()}>
                            {(k) => (
                              <td>
                                <Cell value={r()[k]} schema={subSchema(items(), k)} />
                              </td>
                            )}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              )
            }}
          </Show>
        </Show>
      )}
    </Match>
    <Match when={isRecord(props.value) ? props.value : undefined}>
      {(rec) => (
        <dl class="kv">
          <For each={Object.entries(rec()).filter(([, v]) => present(v))} keyed={([k]) => k}>
            {(e) => (
              <>
                <dt>{keyLabel(props.schema, e()[0])}</dt>
                <dd>
                  <Cell value={e()[1]} schema={subSchema(props.schema, e()[0])} />
                </dd>
              </>
            )}
          </For>
        </dl>
      )}
    </Match>
  </Switch>
)

const postStages = ["polish", "record", "theater", "passage"] as const
const stageLabel = (stage: (typeof postStages)[number]) =>
  t(stage === "theater" ? "readings.aside" : stage === "passage" ? "readings.passage" : stageNames[stage])

/** Its prose failed, or was stopped before any came: it narrates again in place while nothing follows it. */
export const narratesAgain = (n: Node) => n.proseStatus === "failed" || (n.proseStatus === "stopped" && !n.prose)

export const Settlement = (props: { node: Node }) => {
  const busy = read(working)
  const byParent = read(childrenByParent)
  return (
    <Show when={!isSettlingNode(props.node.id)}>
      <Show when={narratesAgain(props.node)}>
        <aside class="settlement">
          <Warning aria-hidden="true" />
          <div class="body">
            <p>{t(stageNames.narrate)}</p>
            <p class="detail">
              <Show when={props.node.proseStatus === "failed"} fallback={t("app.stopped")}>
                <StageFailure code={props.node.stages?.narrate?.code} />
              </Show>
            </p>
          </div>
          <Show when={!byParent().get(props.node.id)?.length}>
            <div class="btns">
              <button
                type="button"
                class="btn sm"
                disabled={busy()}
                aria-label={t("readings.retryStage", { stage: t(stageNames.narrate) })}
                onClick={() => void turn.retry(props.node.id).catch(() => undefined)}
              >
                {t("common.retry")}
              </button>
            </div>
          </Show>
        </aside>
      </Show>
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
              <div class="btns">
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
    </Show>
  )
}

const StageMenuPopup = (props: { node: Node; n: number; polish: boolean; record: boolean; autoOpen?: boolean }) => {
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
        if (id === "polish" || id === "record") turn.runStage(props.node.id, id)
      }}
    >
      <MenuTrigger class="icon" aria-label={t("readings.stagesOf", { n: props.n })} data-tip="">
        <More />
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align="end" sideOffset={4}>
        <MenuItem class="item" value="polish" disabled={!props.polish}>
          {t("readings.repolish")}
        </MenuItem>
        <MenuItem class="item" value="restore" disabled={!props.node.canUnpolish}>
          {t("readings.restoreProse")}
        </MenuItem>
        <MenuItem class="item" value="record" disabled={!props.record}>
          {t("readings.recalculate")}
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

export const SettleTurn = (props: { node: Node }) => {
  const busy = read(working)
  const record = () => !!props.node.stages?.record || !compiledOf(storyCard.current?.state).isEmpty
  return (
    <Show
      when={
        !busy() &&
        (props.node.input.text || props.node.input.note || props.node.input.invoke?.length) &&
        record() &&
        isUnsettledHead(props.node.id)
      }
    >
      <button type="button" class="btn ghost sm" onClick={() => turn.runStage(props.node.id, "record")}>
        {t("readings.settleTurn")}
      </button>
    </Show>
  )
}

export const StageMenu = (props: { node: Node; n: number; lazy?: boolean; menuOnly?: boolean }) => {
  const busy = read(working)
  const [armed, setArmed] = createSignal(false)
  const polish = () =>
    props.node.canUnpolish ||
    !!props.node.stages?.polish ||
    !!storyCard.current?.layer.lexicon?.some((e) => e.enabled !== false)
  const record = () => !!props.node.stages?.record || !compiledOf(storyCard.current?.state).isEmpty
  return (
    <Show
      when={
        !busy() &&
        (props.node.input.text || props.node.input.note || props.node.input.invoke?.length) &&
        (polish() || record())
      }
    >
      <Show when={!props.menuOnly && isUnsettledHead(props.node.id)}>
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
            data-tip=""
            aria-haspopup="menu"
            aria-expanded="false"
            onClick={() => setArmed(true)}
          >
            <More />
          </button>
        }
      >
        <StageMenuPopup node={props.node} n={props.n} polish={polish()} record={record()} autoOpen={armed()} />
      </Show>
    </Show>
  )
}

type El<K extends Element["kind"]> = Extract<Element, { kind: K }>
const scalarText = (v: unknown) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v))
const isProseValue = (was: string, now: string, changed: boolean) =>
  was.includes("\n") || now.includes("\n") || now.length > 20 || (changed && was.length + now.length > 24)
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
              <span class="num">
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
      {(el) => {
        const changed = () => el().was !== el().now
        const wasText = () => scalarText(el().was)
        const nowText = () => scalarText(el().now)
        const prose = () => isProseValue(wasText(), nowText(), changed())
        return (
          <Show
            when={prose()}
            fallback={
              <div class="row value">
                <span class="label">{el().label}</span>
                <span class="num">
                  <Show when={changed()}>
                    {wasText()} <Change aria-hidden="true" />
                  </Show>
                  {nowText()}
                </span>
              </div>
            }
          >
            <div class="value-block">
              <span class="label">{el().label}</span>
              <Show when={changed()}>
                <p class="val-was">{wasText()}</p>
              </Show>
              <p class="val-now">{nowText()}</p>
            </div>
          </Show>
        )
      }}
    </Match>
    <Match when={is(props.el, "clue")}>
      {(el) => (
        <div class="clue">
          <Clue aria-hidden="true" />
          <p>{el().text}</p>
        </div>
      )}
    </Match>
    <Match when={is(props.el, "data")}>
      {(el) => (
        <div class="product">
          <span class="plabel">{el().label}</span>
          <Value value={el().value} schema={el().schema} />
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
      const v = view()
      return v ? record(compiledOf(v.state), detail(), whens(v)) : []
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

/** The sibling actions on a node: Swipe (the turn again), Reword (the same turn from narrate, keeping
 *  this turn's deliveries and direction), Edit (the prose editable in place, App.tsx `Editor`), and Copy (the prose
 *  onto the clipboard). Shown at the end of the row under each turn's prose (App.tsx `Section`'s footer, after the
 *  Record pill and the version count), the way the line's bubble shows its own (reader.css). 小剧场 is not one of them
 *  (`Demand`). */
export const Rewrite = (props: {
  rerun: boolean // the turn has an input to run the narrator from again; an opening has not, only Edit & Copy show
  node: Id
  text: string
  extra?: JSX.Element
}) => {
  const busy = read(working)
  const [copied, setCopied] = createSignal(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  const copy = () =>
    void copyText(props.text).then((ok) => {
      if (!ok) return
      setCopied(true)
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => setCopied(false), 1200)
    })
  const act = (label: Key, run: () => void, icon: JSX.Element) => (
    <button type="button" class="icon" aria-label={t(label)} data-tip="" onClick={run}>
      {icon}
    </button>
  )
  return (
    <Show when={!busy()}>
      <span class="spacer" />
      <span class="acts" role="toolbar" aria-label={t("readings.turnActions")}>
        <Show when={props.rerun}>
          {act("common.swipe", () => turn.swipe(props.node), <Swipe />)}
          {act("common.reword", () => turn.reword(props.node), <Reword />)}
        </Show>
        {act(
          "common.edit",
          () => registry.set(editing, registry.get(editing) === props.node ? null : props.node),
          <Edit />,
        )}
        <button
          type="button"
          class="icon"
          aria-label={t("common.copy")}
          data-tip=""
          disabled={!props.text}
          onClick={copy}
        >
          <Show when={copied()} fallback={<Copy />}>
            <Check />
          </Show>
        </button>
        {props.extra}
      </span>
    </Show>
  )
}

/** 小剧场 in a turn's row, beside the Record pill: a menu of the theater products the node can still be asked for (the
 *  `demand` action: one record call over the node's scene, the answer kept on the node, no turn), named by the card;
 *  nothing to ask for, no button. Not a sibling action (the demand runs no narrate). A failed demand has no draft to
 *  carry its ghost: the reason shows after the menu in the row of the node that asked (turn-state.ts `demanded`, set by the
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
      <MenuTrigger
        class="icon"
        disabled={props.busy}
        aria-label={t("readings.asideOf", { n: props.n })}
        data-tip={t("readings.aside")}
      >
        <Aside aria-hidden="true" />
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
    demandable(view()?.layer?.theaters ?? [], props.node, view()?.media, view()?.catalogs, props.consumedIds)
  return (
    <>
      <Show when={demands().length}>
        <Show
          when={!props.lazy || armed()}
          fallback={
            <button
              type="button"
              class="icon"
              disabled={busy()}
              aria-label={t("readings.asideOf", { n: props.n })}
              data-tip={t("readings.aside")}
              aria-haspopup="menu"
              aria-expanded="false"
              onClick={() => setArmed(true)}
            >
              <Aside aria-hidden="true" />
            </button>
          }
        >
          <DemandMenu node={props.node} n={props.n} demands={demands()} busy={busy()} autoOpen={armed()} />
        </Show>
      </Show>
      <Show
        when={(isDemanded(props.node.id) || (isErrorNode(props.node.id) && !narratesAgain(props.node))) && failed()}
      >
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

/** A turn's 小剧场 between its prose and its row: each unconsumed theater the node has an answer for (on by default,
 *  or demanded), drawn by its value, with one key that asks for it again (the same id demanded: history.ts replaces it
 *  in place). Custom `ViewShell`s render bare in the column via `StateViews` without this `.product.theater` wrapper,
 *  while the theaters they consume are skipped here and re-rollable via `Demand`. */
const emptyConsumed: ReadonlySet<string> = new Set()

export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id))
/** Theaters the default chrome leaves alone on a node: those claimed by an active view on that node. */
export const claimedNodeTheaters = (
  view: CardView | null | undefined,
  node: Node,
  head = false,
): ReadonlySet<string> => {
  if (!view?.views?.length) return emptyConsumed
  return runtimeClaimedTheaters(view.views, {
    head,
    theater: node.theater,
    applicableViews: node.applicableViews,
  })
}
export const Theater = (props: {
  values: Readonly<Record<string, unknown>>
  consumedIds?: ReadonlySet<string>
  node?: Node
}) => {
  const view = () => storyCard.current
  const busy = read(working)
  const answered = () => {
    const illustIds = illustrationTheaterIds(view()?.media)
    const skip = props.consumedIds
    // the track pick behind `media.bgm` is the player's to hear, not a block to read
    const bgmId = view()?.media?.bgm?.theater
    return theater(view()?.layer?.theaters ?? []).filter(
      (p) => !illustIds.has(p.id) && p.id !== bgmId && !skip?.has(p.id) && props.values[p.id] !== undefined,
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
                    type="button"
                    class="icon"
                    aria-label={t("readings.again")}
                    data-tip={t("readings.again")}
                    disabled={busy()}
                    onClick={() => (dismiss(), turn.demand(n().id, p().id))}
                  >
                    <Die />
                  </button>
                </span>
              )}
            </Show>
          </div>
          <Value value={props.values[p().id]} schema={p().schema} />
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
      <button type="button" class="icon" aria-label={t("common.record")} data-tip="" onClick={open}>
        <Record aria-hidden="true" />
      </button>
      <Show when={mounted()}>
        <RecordModal node={props.node} n={props.n} onReady={(handle) => (dlg = handle)} />
      </Show>
    </>
  )
}

export const RecordSheet = (props: { node: Node; n: number }) => {
  const activeStage = (): "polish" | "record" => {
    const s = stage()
    return s === "polish" || s === "record" ? s : "record"
  }
  return (
    <Switch>
      <Match when={isSettlingNode(props.node.id)}>
        <TurnStatus kind={activeStage()} variant="pill" />
        <Button class="btn ghost sm" onClick={() => turn.skipStage(props.node.id, activeStage())}>
          {activeStage() === "polish" ? t("readings.skipPolish") : t("readings.skipRecord")}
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
      const v = view()
      return v && last() ? status(compiledOf(v.state), current().state, whens(v)) : []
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

const StandingPortraits = () => {
  const portraits = activePortraits
  return (
    <Show when={portraits().length}>
      <section class="portraits">
        <h2>{t("readings.portraits")}</h2>
        <div class="portrait-grid">
          <For each={portraits()} keyed={(p) => p.id}>
            {(p) => (
              <figure class="portrait-card">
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
                <figcaption class="portrait-card-caption">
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

/** 读数, a page over the reader: the world now, the active portraits beside Status (one over the other on a narrow
 *  stage). A turn's change is its Record pill's (`RecordSheet`), not this page's. */
export const StatusPage = () => (
  <div class="status-page">
    <header>
      <button type="button" class="icon" aria-label={t("common.backToStory")} onClick={close}>
        <Back />
      </button>
      <h1>{t("side.readings")}</h1>
    </header>
    <div class="status-body">
      <StandingPortraits />
      <div class="still">
        <section class="status">
          <h2>{t("common.status")}</h2>
          <AsyncView>
            <StatusTable />
          </AsyncView>
        </section>
      </div>
    </div>
  </div>
)
