// One renderer per reading element (src/record.ts projects them; this file only draws), and a JSON value as a reader
// reads it: the Record (turn-record.tsx), the Status table (status-page.tsx), the 小剧场 (theater-blocks.tsx) and the
// inspector draw with these.
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { Change, Clue } from "./icons.tsx"
import { t } from "./i18n.ts"
import type { Element } from "./record.ts"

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
