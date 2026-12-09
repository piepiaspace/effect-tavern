import { dynamic } from "@solidjs/web"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/solid/tree"
import type { JSX } from "@solidjs/web"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { SourceRef } from "@effect-tavern/runtime/src/trace.ts"
import { AsyncView } from "./async-view.tsx"
import { fetchDetail, fetchTrace, fetchContext } from "./wire.ts"
import { HI, LO, LOOKUP } from "@effect-tavern/runtime/src/decision.ts"
import { readoutOptions } from "@effect-tavern/runtime/src/card.ts"
import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js"
import { read } from "./bridge.ts"
import { copyText } from "./host.ts"

const POLISH_TAG: Record<string, { key: Key; tone: string }> = {
  cliche: { key: "polish.tagCliche", tone: "warn" },
  filler: { key: "polish.tagFiller", tone: "bad" },
  density: { key: "polish.tagDensity", tone: "density" },
  tone: { key: "polish.tagTone", tone: "tone" },
  echo: { key: "polish.tagEcho", tone: "ok" },
}
const polishTagDisplay = (tag: string): { label: string; tone: string } | undefined => {
  const entry = POLISH_TAG[tag]
  return entry ? { label: t(entry.key), tone: entry.tone } : undefined
}
import {
  Back,
  Card,
  Change,
  Chat,
  Check,
  Close,
  Clue,
  Copy,
  Die,
  Edit,
  EyeOff,
  Insert,
  Lightning,
  List,
  Model,
  Next,
  Package,
  Play,
  Plus,
  Prev,
  Read,
  Record as RecordIcon,
  Reword,
  Stack,
  Status,
  Trash,
  Warning,
  Write as Feather,
} from "./icons.tsx"
import {
  above,
  allHits,
  asAsked,
  busy,
  byProduct,
  cached,
  chain,
  defaultView,
  digest,
  flat,
  labelOf,
  landing,
  lineHits,
  nativeTrace,
  polishPairs,
  precheck,
  reasoning,
  recorded,
  recovered,
  rows,
  said,
  shownResult,
  shownValue,
  stepOps,
  totals,
  unfolded,
  writes,
  type Call,
  type Facts,
  type Line,
  type Op,
  type Pill,
  type Row,
  type Write,
} from "./inspect.ts"
import { KeyValues, Reading, Shaped, StageFailure } from "./readings.tsx"
import { Segment, WrapMark } from "./controls.tsx"
import { Marked, RequestView } from "./request-view.tsx"
import { previewFromPlay, sourceDestination } from "./prompt-tree-state.ts"
import { channelOf, fields, lineOf, versions, whens, type Element } from "./record.ts"
import { openSettings } from "./settings-navigation.ts"
import { packs, activeOf, card, cards, isFreeChat, log, path, registry, tabs, type Id } from "./store.ts"
import { close, editCard, open } from "./pages.ts"
import { t, type Key } from "./i18n.ts"
import { failureText } from "./failure.ts"

// the input's channel in the harness's own words (the inspector speaks English like its stage names)
const CHANNEL = { act: "act", note: "note", both: "act + note", invoke: "invoke", greeting: "greeting" } as const

// ───────── The Inspect page: one turn from the harness's view ─────────
// A full page over the reader (the reader stays mounted, so a turn in flight keeps streaming under it). Left, the turn
// as a chain (inspect.ts `chain`): one line each for the input, every call that ran, a tool stage's steps under their
// call, what the turn recorded and the hooks left, a hairline per level and nothing taller than a line. Right, the
// picked line's detail: what came of it, and a call's request and stored JSON behind tabs. Content only ever opens
// there, so no line moves as it is read. The record line draws what the node keeps, the calls under it what each
// answered, so a failed attempt shows beside what landed, and a turn whose calls are gone still shows its record. On a
// phone the two are one tab each: a tap on a line opens its detail, and the chain keeps its place behind it. Opens on
// the path's last node; prev / next walk the path, `[` `]` too, Escape goes back (pages.ts).
const fmt = (n: number) => n.toLocaleString("en-US")
const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
const PTEXT = "m-0 text-body leading-prose whitespace-pre-wrap"
const FROM = "from shrink-0 inline-flex items-center gap-1 text-ink-3 text-caption font-normal"
const TRUNC = "min-w-0 truncate"
const UNDER = "under shrink-0 inline-flex items-center gap-0.5 text-warn text-caption"
const HITS = "hits shrink-0 px-1 rounded-pill bg-ink text-surface-1 font-mono text-caption"
const COL = "flex-1 min-h-0 flex flex-col"

/** The number slots: time, ↑ in, ↓ out, and the cache (read, or written when nothing was read) when the turn has
 *  any. The words live in each slot's hint. */
const Slot = (p: { tip: Key; mark: string; value?: number }) => (
  <span class="empty:hidden" title={t(p.tip)}>
    <Show when={p.value !== undefined}>
      <i class="not-italic opacity-70">{p.mark}</i>
      {fmt(p.value!)}
    </Show>
  </span>
)
const Metrics = (props: { ms?: number; usage?: Call["usage"]; cache: boolean }) => (
  <span class="metrics inline-flex shrink-0 gap-3 text-ink-3 font-mono text-caption whitespace-nowrap">
    <span class="empty:hidden" title={t("inspector.time")}>
      {props.ms === undefined ? "" : secs(props.ms)}
    </span>
    <Slot tip="inspector.in" mark="↑" value={props.usage?.input} />
    <Slot tip="inspector.out" mark="↓" value={props.usage?.output} />
    <Show when={props.cache}>
      <Show
        when={props.usage?.cacheRead || !props.usage?.cacheWrite}
        fallback={<Slot tip="inspector.cacheWrite" mark="+" value={props.usage?.cacheWrite ?? 0} />}
      >
        <Slot tip="inspector.cacheRead" mark="↻" value={props.usage?.cacheRead || undefined} />
      </Show>
    </Show>
  </span>
)

const Pills = (props: { pills: readonly Pill[] }) => {
  const word = (p: Pill) =>
    p.word === "precheck"
      ? t("inspector.precheck")
      : p.word === "escalate"
        ? t("inspector.escalate")
        : p.word === "stopped"
          ? t("common.stopped")
          : p.word === "exhausted"
            ? t("inspector.exhausted")
            : p.word === "failed"
              ? t("inspector.failed")
              : p.word === "sentences"
                ? t("inspector.sentences", { n: p.n ?? 0 })
                : ""
  return (
    <For each={props.pills} keyed={false}>
      {(p) => (
        <span class={{ tag: true, [p().tone ?? "plain"]: true }} title={p().hint}>
          {p().text ?? word(p())}
        </span>
      )}
    </For>
  )
}

// a record operation's word, the Record's own (readings.tsx); a tool this page does not know keeps its name
const verb = (v: string) =>
  v === "insert" || v === "patch" || v === "remove" || v === "replace" ? t(`readings.${v}`) : v
const is = <T extends { kind: string }, K extends T["kind"]>(o: T, k: K) =>
  o.kind === k ? (o as Extract<T, { kind: K }>) : undefined

type Glyph = typeof Check
const VERB: Record<string, Glyph> = { insert: Plus, remove: Trash, patch: Edit, replace: Edit, read: Read }
const STAGE = {
  lookup: Clue,
  decide: Die,
  direct: List,
  narrate: Feather,
  check: Check,
  polish: Reword,
  record: Edit,
} as const
const opGlyph = (o: Op): Glyph =>
  o.error !== undefined
    ? Warning
    : o.kind === "search"
      ? Clue
      : o.kind === "read"
        ? Read
        : o.kind === "wrote"
          ? Check
          : (VERB[o.verb] ?? Change)
const productGlyph = (f: Facts, id: string): Glyph => {
  const p = f.product(id)
  return p?.role === "theater" ? (p.surface === "composer" ? Insert : Play) : p?.role === "world" ? Edit : RecordIcon
}
const glyphOf = (line: Line, facts: Facts): Glyph => {
  const of = line.of
  switch (of.kind) {
    case "input":
      return Chat
    case "untold":
      return EyeOff
    case "draft":
      return Stack
    case "record":
      return RecordIcon
    case "step": {
      const ops = stepOps(of.step, facts)
      return ops.some((o) => o.error !== undefined) ? Warning : ops[0] ? opGlyph(ops[0]) : Model
    }
    case "call": {
      const c = of.row.call
      if (c.via === "decision") return Status
      if (c.phase === "check" && of.row.status === "failed") return Close
      return c.product ? productGlyph(facts, c.product) : STAGE[c.phase]
    }
  }
}
const Icon = (props: { of: Glyph }) => {
  const Shown = dynamic(() => props.of)
  return <Shown aria-hidden="true" />
}

const factsFor = (line: Line, facts: Facts): Facts =>
  line.of.kind === "call" || line.of.kind === "step"
    ? asAsked([line.of.row], facts)
    : line.of.kind === "record"
      ? asAsked(line.of.rows, facts)
      : facts
/** Red: the line failed itself. The count: failures under it that did not fail it. */
const trouble = (line: Line): { bad: boolean; under: number } => {
  const of = line.of
  if (of.kind === "call") return { bad: of.row.status === "failed", under: recovered(of.row) }
  if (of.kind === "step") return { bad: of.step.calls.some((c) => !c.result.ok), under: 0 }
  if (of.kind !== "record") return { bad: false, under: 0 }
  const bad = of.rows.findLast((r) => !r.call.product)?.status === "failed"
  return { bad, under: bad ? 0 : of.rows.filter((r) => r.status === "failed").length }
}
const spent = (line: Line): { ms?: number; usage?: Call["usage"] } => {
  const of = line.of
  if (of.kind === "call") return { ms: of.row.call.ms, usage: of.row.call.usage }
  if (of.kind === "step") return { ms: of.step.ms, usage: of.step.usage }
  if ((of.kind === "draft" || of.kind === "record") && of.rows.length) return { ms: busy(of.rows.map((r) => r.call)) }
  return {}
}

/** What a step did, one item a tool call: the line's glyph is the first one's, the others bring their own. */
const Ops = (props: { ops: readonly Op[] }) => (
  <span class="min-w-0 inline-flex items-center gap-3 overflow-hidden">
    <For each={props.ops} keyed={false}>
      {(op, i) => (
        <span class="op min-w-0 inline-flex items-center gap-1 overflow-hidden">
          <Show when={i > 0}>
            <Icon of={opGlyph(op())} />
          </Show>
          <Switch>
            <Match when={is(op(), "search")}>
              {(o) => (
                <>
                  <span class="min-w-0 truncate">{o().query}</span>
                  <Show when={o().n !== undefined}>
                    <span class="font-mono text-caption">→ {o().n}</span>
                  </Show>
                </>
              )}
            </Match>
            <Match when={is(op(), "read")}>{(o) => <span class={TRUNC}>{o().titles.join("，")}</span>}</Match>
            <Match when={is(op(), "op")}>
              {(o) => (
                <>
                  <Show when={o().verb !== "read"}>
                    <b class="shrink-0 font-medium">{verb(o().verb)}</b>
                  </Show>
                  <span class={TRUNC}>{o().target}</span>
                </>
              )}
            </Match>
            <Match when={is(op(), "wrote")}>{(o) => <span class={TRUNC}>{o().names.join("，")}</span>}</Match>
          </Switch>
          <Show when={op().error}>{(e) => <span class="font-mono text-caption">{e()}</span>}</Show>
        </span>
      )}
    </For>
  </span>
)

/** A line's name: the stage by its phase id, a product by its shown name; a step is what it did. */
const Name = (props: { line: Line; facts: Facts }) => (
  <Switch>
    <Match when={props.line.of.kind === "input"}>{t("inspector.input")}</Match>
    <Match when={props.line.of.kind === "untold"}>{t("inspector.untold")}</Match>
    <Match when={props.line.of.kind === "record"}>{props.line.of.kind}</Match>
    <Match when={is(props.line.of, "draft")}>
      {(of) => (
        <>
          {t("common.draft")} {of().draft}
        </>
      )}
    </Match>
    <Match when={is(props.line.of, "call")}>
      {(of) => (
        <>
          <Show
            when={of().row.call.product}
            fallback={of().row.phase === "record" ? t("inspector.settle") : of().row.phase}
          >
            {labelOf(props.facts, of().row.call.product!)}
          </Show>
          <Show when={of().ord}>{(n) => <span class="text-ink-3 font-normal">{n()}</span>}</Show>
          <Show when={of().row.call.wrap}>
            <WrapMark />
          </Show>
        </>
      )}
    </Match>
    <Match when={is(props.line.of, "step")}>
      {(of) => {
        const ops = createMemo(() => stepOps(of().step, props.facts))
        return (
          <Show when={ops().length} fallback={t("inspector.reasoning")}>
            <Ops ops={ops()} />
          </Show>
        )
      }}
    </Match>
  </Switch>
)

interface Shown {
  facts: Facts
  q: string
  input: string
  untold: number
}
/** The rest of a line: what its stage decided, in what room is left. */
const Summary = (props: { line: Line; facts: Facts; shown: Shown }) => {
  const head = createMemo(() => {
    const of = props.line.of
    return of.kind === "call" ? digest(of.row, of.nth, props.facts) : undefined
  })
  return (
    <span class="sum flex-1 min-w-0 items-center gap-1 overflow-hidden text-ink-3 whitespace-nowrap">
      <Show when={trouble(props.line).under}>
        {(n) => (
          <span class={UNDER} title={t("inspector.failed")}>
            <Warning class="size-3" aria-hidden="true" />
            {n()}
          </span>
        )}
      </Show>
      <Switch>
        <Match when={props.line.of.kind === "input"}>
          <span class="min-w-0 truncate">{props.shown.input}</span>
        </Match>
        <Match when={props.line.of.kind === "untold"}>{props.shown.untold}</Match>
        <Match when={is(props.line.of, "draft")?.failed}>{t("inspector.discarded")}</Match>
        <Match when={head()}>
          {(h) => (
            <>
              <Pills pills={h().pills} />
              <Show when={h().note}>{(n) => <span class="min-w-0 truncate">{n()}</span>}</Show>
              <Show when={h().line}>{(l) => <span class="min-w-0 truncate">{l()}</span>}</Show>
            </>
          )}
        </Match>
      </Switch>
    </span>
  )
}

const Lines = (props: { lines: readonly Line[]; shown: Shown }) => (
  <For each={props.lines} keyed={(l) => l.id}>
    {(line) => {
      const facts = createMemo(() => factsFor(line(), props.shown.facts))
      const hits = createMemo(() => allHits(line(), props.shown.q))
      const cost = createMemo(() => spent(line()))
      return (
        <TreeItem value={line().id}>
          <TreeItemLabel
            class={{
              "ln flex items-center gap-2 px-2 rounded-base cursor-pointer select-none": true,
              step: line().of.kind === "step",
              bad: trouble(line()).bad,
              "opacity-60": !!is(line().of, "draft")?.failed,
            }}
          >
            <Icon of={glyphOf(line(), facts())} />
            <span class="nm truncate inline-flex items-center gap-1">
              <Name line={line()} facts={facts()} />
            </span>
            <Show when={line().kids}>
              <TreeItemIndicator class="tw shrink-0 grid place-items-center h-full -mx-2 text-ink-3">
                <Next aria-hidden="true" />
              </TreeItemIndicator>
            </Show>
            <Show when={hits()}>{(h) => <span class={HITS}>{h()}</span>}</Show>
            <Summary line={line()} facts={facts()} shown={props.shown} />
            <span class="cost shrink-0 grid grid-cols-[3rem_3.25rem] text-ink-3 font-mono text-caption text-end">
              <span>{cost().ms === undefined ? "" : secs(cost().ms!)}</span>
              <span>{cost().usage ? `↓${fmt(cost().usage!.output)}` : ""}</span>
            </span>
          </TreeItemLabel>
          <Show when={line().kids}>
            {(kids) => (
              <TreeGroup class={{ kids: true, "opacity-60": !!is(line().of, "draft")?.failed }}>
                <Lines lines={kids()} shown={props.shown} />
              </TreeGroup>
            )}
          </Show>
        </TreeItem>
      )
    }}
  </For>
)

// ───────── The detail ─────────

/** Whose product it is: the card's, or a pack's by its name. */
const From = (props: { of: string | undefined }) => {
  const all = read(packs)
  return (
    <Show when={props.of}>
      {(from) => (
        <span class={FROM}>
          <Show
            when={from() === "card"}
            fallback={
              <>
                <Package class="size-[13px]" aria-hidden="true" />
                {all().find((p) => p.id === from())?.name ?? from()}
              </>
            }
          >
            <Card class="size-[13px]" aria-hidden="true" />
            {t("card.card")}
          </Show>
        </span>
      )}
    </Show>
  )
}
const Part = (props: { icon: Glyph; title: JSX.Element; from?: string; children?: JSX.Element }) => (
  <section class="part flex flex-col gap-2">
    <h3 class="m-0 flex items-center gap-2 text-body font-semibold">
      <Icon of={props.icon} />
      <span>{props.title}</span>
      <From of={props.from} />
    </h3>
    <div class="min-w-0 ps-[calc(var(--icon-sm)+var(--space-2))] flex flex-col gap-2">{props.children}</div>
  </section>
)

/** The changes by the product they wrote, in the order it was first touched. */
const Writes = (props: { of: readonly Write[]; facts: Facts }) => (
  <For each={byProduct(props.of)} keyed={(g) => g.id}>
    {(group) => (
      <Part
        icon={VERB[group().writes.length === 1 ? group().writes[0].verb : "patch"]}
        title={labelOf(props.facts, group().id)}
        from={props.facts.product(group().id)?.from}
      >
        <For each={group().writes} keyed={false}>
          {(w) => (
            <div class="mt-2 first:mt-0">
              <Show when={group().writes.length > 1 || w().entity}>
                <p class="mt-0 mb-1">
                  <span class="tag">{verb(w().verb)}</span> {w().entity}
                </p>
              </Show>
              <Show when={w().deltas}>
                {(ds) => (
                  <dl class="m-0 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-y-1 gap-x-4 text-body leading-[1.55]">
                    <For each={ds()} keyed={(d) => d.key}>
                      {(d) => (
                        <>
                          <dt class="text-ink-3 wrap-anywhere">{d().key}</dt>
                          <dd class="m-0 whitespace-pre-wrap wrap-anywhere">
                            <Show when={d().was !== undefined}>
                              <del class="text-ink-3">{shownValue(d().was)}</del>
                            </Show>
                            <Show when={d().was !== undefined && d().now !== undefined}>
                              <Change class="inline-block size-3 mx-1 align-[-1px] text-ink-3" aria-hidden="true" />
                            </Show>
                            <Show when={d().now !== undefined}>{shownValue(d().now)}</Show>
                          </dd>
                        </>
                      )}
                    </For>
                  </dl>
                )}
              </Show>
              <Show when={w().whole}>
                {(v) => (
                  <>
                    <Show when={typeof v().was === "string" && v().was !== v().now}>
                      <p class="val">
                        <del class="text-ink-3">{v().was as string}</del>
                      </p>
                    </Show>
                    <Show
                      when={props.facts.product(w().product)?.shape}
                      fallback={<p class="val">{shownValue(v().now)}</p>}
                    >
                      {(shape) => <Shaped shape={shape()} value={v().now} />}
                    </Show>
                  </>
                )}
              </Show>
            </div>
          )}
        </For>
      </Part>
    )}
  </For>
)
const Products = (props: { of: Readonly<Record<string, unknown>>; facts: Facts }) => (
  <For each={Object.entries(props.of).filter(([, v]) => v !== undefined && v !== "")} keyed={([id]) => id}>
    {(e) => (
      <Part
        icon={productGlyph(props.facts, e()[0])}
        title={labelOf(props.facts, e()[0])}
        from={props.facts.product(e()[0])?.from}
      >
        <Show when={props.facts.product(e()[0])?.shape} fallback={<p class="val">{shownValue(e()[1])}</p>}>
          {(shape) => <Shaped shape={shape()} value={e()[1]} />}
        </Show>
      </Part>
    )}
  </For>
)
/** decide's pre-check asks two questions of its own (runtime decision.ts `decideQuestions`); the rest are the card's. */
const DECIDE_LINE: Record<string, Key> = { next: "inspector.decideNext", intent: "inspector.decideIntent" }
/** The readouts' answers: each question's id and the option taken. */
const Answers = (props: { of: Readonly<Record<string, string>> }) => (
  <Show when={Object.keys(props.of).length}>
    <Part icon={Status} title={t("inspector.readouts")}>
      <KeyValues of={props.of} />
    </Part>
  </Show>
)
const Fault = (props: { call: Call }) => (
  <Show when={props.call.fault}>{(f) => <p class="m-0 text-danger wrap-anywhere">{failureText(f())}</p>}</Show>
)

/** What one call answered. */
const Answer = (props: { row: Row; nth: number; facts: Facts; q: string }) => {
  const c = () => props.row.call
  const value = () => {
    const { product, out } = c()
    return product && out && typeof out === "object"
      ? { [product]: (out as Record<string, unknown>)[product] }
      : undefined
  }
  const readItems = () =>
    (nativeTrace(c().out)?.steps ?? []).flatMap((s) =>
      s.calls.flatMap((k) =>
        k.name === "read_context" && k.result.ok && Array.isArray(k.result.value)
          ? (k.result.value as { resourceId?: string; title?: string; text?: string }[]).filter((r) => r.text)
          : [],
      ),
    )
  return (
    <>
      <Show when={c().via !== "decision"}>
        <Fault call={c()} />
      </Show>
      <Switch>
        <Match when={recorded(props.row)}>
          {(r) => (
            <>
              <Writes of={writes(r().changes, props.facts.product)} facts={props.facts} />
              <Answers of={r().answers} />
              <Products of={r().products} facts={props.facts} />
            </>
          )}
        </Match>
        <Match when={nativeTrace(c().out)}>
          {(trace) => (
            <>
              <Show when={trace().status !== "completed"}>
                <p class="m-0 text-danger wrap-anywhere">
                  <Pills pills={digest(props.row, props.nth, props.facts).pills.filter((p) => p.tone)} />{" "}
                  {trace().reason}
                </p>
              </Show>
              <For each={readItems()} keyed={false}>
                {(r) => (
                  <Part icon={Read} title={r().title ?? r().resourceId ?? ""}>
                    <p class={PTEXT}>{r().text}</p>
                  </Part>
                )}
              </For>
            </>
          )}
        </Match>
        <Match when={c().via === "decision"}>
          <div>
            <For each={precheck(c().out, props.row.phase).lines} keyed={false}>
              {(l) => {
                // a line's own thresholds, else the stage's: lookup has one, both ticks on it; a score has none
                const band = () =>
                  l().band ?? (l().score ? [0, 0] : props.row.phase === "lookup" ? [LOOKUP, LOOKUP] : [LO, HI])
                const fill = () => {
                  const s = l().score
                  return s ? s.value / s.scale : (l().p ?? 0)
                }
                return (
                  <div class="grid grid-cols-[minmax(0,1fr)_8rem_3ch] items-center gap-x-3">
                    <span class={{ "min-w-0 truncate": true, "text-ok": !!l().read }}>
                      <Show when={l().choice}>{(ch) => <span class="font-mono me-2 text-ink">{ch()}</span>}</Show>
                      {DECIDE_LINE[l().label] && props.row.phase === "decide" ? t(DECIDE_LINE[l().label]) : l().label}
                    </span>
                    <span
                      class="bar"
                      style={{ "--bar-p": fill(), "--bar-lo": band()[0], "--bar-hi": band()[1] }}
                      data-none={(l().p === null && !l().score) || undefined}
                    />
                    <span class="font-mono text-caption text-end text-ink-2">
                      {l().score
                        ? `${Math.round(l().score!.value)}/${l().score!.scale}`
                        : l().p === null
                          ? ""
                          : l().p!.toFixed(2)}
                    </span>
                  </div>
                )
              }}
            </For>
            <Show when={precheck(c().out, props.row.phase).error}>{(e) => <KeyValues of={{ error: e() }} />}</Show>
          </div>
        </Match>
        <Match when={typeof c().out === "string"}>
          <p class={PTEXT}>
            <Marked text={c().out as string} q={props.q} />
          </p>
        </Match>
        <Match when={props.row.phase === "polish" && c().out}>
          <For each={polishPairs(c())} keyed={false}>
            {(p) => (
              <div class="flex items-baseline flex-wrap gap-1 leading-[1.6]">
                <Show when={p().tags.length > 0 || p().judges.length > 0 || p().hits.length > 0}>
                  <div class="flex items-center basis-full grow flex-wrap gap-1">
                    <For each={p().tags}>
                      {(tag) => {
                        const s = polishTagDisplay(tag)
                        return s ? <span class={["tag", s.tone]}>{s.label}</span> : null
                      }}
                    </For>
                    <For each={p().judges}>{(j) => <span class="tag strong">{j}</span>}</For>
                    <Show when={p().hits.length > 0}>
                      <span class="text-caption text-ink-2">{p().hits.join("、")}</span>
                    </Show>
                  </div>
                </Show>
                <Show when={p().before}>
                  {(b) => (
                    <>
                      <del class="text-ink-3">
                        <Marked text={b()} q={props.q} />
                      </del>
                      <Show when={p().after.trim()}>
                        <Change class="shrink-0 size-3 text-ink-3 self-center" aria-hidden="true" />
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={p().after.trim()} fallback={<span class="tag soft">{t("polish.deleted")}</span>}>
                  <span>
                    <Marked text={p().after} q={props.q} />
                  </span>
                </Show>
              </div>
            )}
          </For>
        </Match>
        <Match when={value()}>{(v) => <Products of={v()} facts={props.facts} />}</Match>
        <Match when={c().out}>{(out) => <KeyValues of={out()} />}</Match>
      </Switch>
    </>
  )
}

/** One step of a tool stage: only what it added, the thinking, the text and each call with its answer. */
const StepDetail = (props: { step: Extract<Line["of"], { kind: "step" }>["step"]; facts: Facts; q: string }) => (
  <>
    <Show when={reasoning(props.step)}>
      {(text) => (
        <Part icon={Model} title={t("inspector.reasoning")}>
          <p class={[PTEXT, "text-ink-2"]}>
            <Marked text={text()} q={props.q} />
          </p>
        </Part>
      )}
    </Show>
    <Show when={said(props.step)}>
      {(text) => (
        <p class={PTEXT}>
          <Marked text={text()} q={props.q} />
        </p>
      )}
    </Show>
    <For each={props.step.calls} keyed={(c) => c.toolCallId}>
      {(c) => (
        <Part icon={c().result.ok ? (VERB[/^[a-z]+/.exec(c().name)?.[0] ?? ""] ?? Change) : Warning} title={c().name}>
          <pre>
            <Marked text={shownValue(c().input)} q={props.q} />
          </pre>
          <Show when={shownResult(c())}>
            {(text) => (
              <pre class={{ back: true, "text-danger": !c().result.ok }}>
                <Marked text={text()} q={props.q} />
              </pre>
            )}
          </Show>
        </Part>
      )}
    </For>
  </>
)

const whereOf = (source: SourceRef) => {
  const id = registry.get(card)?.id ?? activeOf(registry.get(tabs)).card
  return sourceDestination(source, {
    cardId: id,
    isFreeChatCard: isFreeChat(id, registry.get(cards)),
    hasPack: (pack) => registry.get(packs).some((p) => p.id === pack),
    hasStory: true,
    hasNode: (node) => registry.get(log).nodes.has(node),
  })
}
const jump = (source: SourceRef) => {
  const dest = whereOf(source)
  if (!dest.ok || !dest.target) return
  switch (dest.target.kind) {
    case "workshop":
      void editCard(dest.target.cardId, dest.target.tab)
      break
    case "pack":
      openSettings("packs", dest.target.packId, dest.target.location)
      break
    case "hat":
      openSettings("templates", dest.target.hatId)
      break
    case "persona":
      openSettings("personas", dest.target.personaId)
      break
    case "inspect":
      open({ inspect: dest.target.nodeId })
      break
    case "timeline":
      open("timeline")
      break
  }
}

type View = "result" | "prompt" | "json"
type Full = Node & Awaited<ReturnType<typeof fetchDetail>>
/** The picked line in full. Made anew for each line, so a view, a scroll or an open message never carries over. */
const Detail = (props: {
  line: Line
  node: Full
  changes: readonly Element[]
  hooks: Awaited<ReturnType<typeof fetchContext>>["playerCatalog"]
  facts: Facts
  cache: boolean
  q: string
}) => {
  const of = () => props.line.of
  const facts = createMemo(() => factsFor(props.line, props.facts))
  const call = () => {
    const x = of()
    return x.kind === "call" ? x.row.call : undefined
  }
  const raw = () => {
    const x = of()
    return x.kind === "call" ? x.row.call : x.kind === "step" ? x.step : undefined
  }
  const views = createMemo((): View[] => [
    "result",
    ...(call()?.msgs.length ? (["prompt"] as const) : []),
    ...(raw() ? (["json"] as const) : []),
  ])
  // the reader's pick of a view holds only under the query it was made with: a new query opens where its marks are
  const [pick, setPick] = createSignal<{ q: string; view: View }>()
  const view = (): View => {
    const p = pick()
    if (p && p.q === props.q) return p.view
    const x = of()
    return x.kind === "call" ? defaultView(x.row, props.q) : "result"
  }
  // a query (or a view under one) brings the first mark to the middle, by the scroller's own scrollTop
  let scroller: HTMLDivElement | undefined
  createEffect(
    () => [props.q, view()] as const,
    ([q]) => {
      if (!q) return
      const id = requestAnimationFrame(() => {
        const m = scroller?.querySelector("mark")
        if (!scroller || !m) return
        const w = scroller.getBoundingClientRect()
        const r = m.getBoundingClientRect()
        scroller.scrollTop += r.top - w.top - (scroller.clientHeight - r.height) / 2
      })
      return () => cancelAnimationFrame(id)
    },
  )
  const [copied, setCopied] = createSignal(false)
  const copy = () => {
    // through the app's host where there is one; "copied" only when the text got to a clipboard
    void copyText(JSON.stringify(raw(), null, 2)).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  const answers = () => {
    const x = of()
    return x.kind === "record" ? (x.rows.flatMap((r) => recorded(r) ?? []).at(-1)?.answers ?? {}) : {}
  }
  const bare = () =>
    !props.changes.length &&
    !props.node.changes.length &&
    !Object.keys(props.node.products).length &&
    !Object.keys(answers()).length
  return (
    <Tabs class={COL} value={view()} onValueChange={(v) => v && setPick({ q: props.q, view: v })}>
      <header class="dhead">
        <Icon of={glyphOf(props.line, facts())} />
        <h2 class="min-w-0 m-0 inline-flex items-center gap-1 overflow-hidden text-heading font-semibold whitespace-nowrap">
          <Name line={props.line} facts={facts()} />
        </h2>
        <Show when={is(of(), "input")}>
          <span class="meta">{CHANNEL[channelOf(props.node)]}</span>
          <button type="button" class="btn sm" onClick={() => previewFromPlay({ nodeId: props.node.id })}>
            {t("promptTree.afterNode")}
          </button>
        </Show>
        <Show when={call()?.mode === "demand"}>
          <span class={FROM}>
            <Lightning class="size-[13px]" aria-hidden="true" />
            {t("packs.onDemand")}
          </span>
        </Show>
        <Show when={call()?.product}>{(id) => <From of={facts().product(id())?.from} />}</Show>
        <Show when={call()?.model}>{(m) => <span class="meta min-w-0 truncate">{m()}</span>}</Show>
        <Show when={spent(props.line).ms !== undefined}>
          <Metrics ms={spent(props.line).ms} usage={spent(props.line).usage} cache={props.cache} />
        </Show>
      </header>
      <Show when={views().length > 1}>
        <div class="dtabs justify-between">
          <TabsList aria-label={t("common.view")}>
            <For each={views()} keyed={(v) => v}>
              {(v) => <TabsTab value={v()}>{t(`inspector.${v()}`)}</TabsTab>}
            </For>
          </TabsList>
          <button type="button" class="icon" aria-label={t("inspector.copyJson")} onClick={copy}>
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </button>
        </div>
      </Show>
      <div class="dscroll flex-1 min-h-0 overflow-y-auto overscroll-contain" ref={(el) => (scroller = el)}>
        <TabsPanel value="result" class="dbody">
          <Switch>
            <Match when={is(of(), "input")}>
              <p class={PTEXT}>{lineOf(props.node)}</p>
              <Show when={(props.node.input.text && props.node.input.note) || props.node.input.invoke?.length}>
                <div class="flex flex-wrap gap-1">
                  <Show when={props.node.input.text && props.node.input.note}>
                    <span class="tag">note: {props.node.input.note}</span>
                  </Show>
                  <For each={props.node.invocations} keyed={(i) => i.resourceId}>
                    {(item) => <span class="tag">{item().title || t("prompts.untitled")}</span>}
                  </For>
                </div>
              </Show>
            </Match>
            <Match when={is(of(), "untold")}>
              <For each={props.hooks} keyed={(r) => r.resourceId}>
                {(r) => (
                  <Part icon={EyeOff} title={r().title || t("prompts.untitled")}>
                    <p class="val">{r().summary}</p>
                  </Part>
                )}
              </For>
            </Match>
            <Match when={is(of(), "record")?.landed}>
              <For each={is(of(), "record")?.rows.filter((r) => r.status === "failed") ?? []} keyed={false}>
                {(r) => <Fault call={r().call} />}
              </For>
              <Show when={props.changes.length || props.node.events.length}>
                <Part icon={Status} title={t("inspector.state")}>
                  <Show when={props.node.events.length}>
                    <div class="flex flex-wrap gap-1">
                      <For each={props.node.events}>{(e) => <span class="tag">{e}</span>}</For>
                    </div>
                  </Show>
                  <div class="record">
                    <For each={props.changes} keyed={false}>
                      {(el) => <Reading el={el()} />}
                    </For>
                  </div>
                </Part>
              </Show>
              <Writes of={writes(props.node.changes, facts().product)} facts={facts()} />
              <Answers of={answers()} />
              <Products of={props.node.products} facts={facts()} />
              <Show when={bare()}>
                <p class="dim">{t("readings.none")}</p>
              </Show>
            </Match>
            <Match when={is(of(), "record") ?? is(of(), "draft")}>
              {(x) => (
                <For each={x().rows} keyed={false}>
                  {(r, i) => (
                    <Show
                      when={x().kind === "draft"}
                      fallback={<Answer row={r()} nth={i} facts={facts()} q={props.q} />}
                    >
                      <Part icon={STAGE[r().phase]} title={r().phase}>
                        <Answer row={r()} nth={i} facts={facts()} q={props.q} />
                      </Part>
                    </Show>
                  )}
                </For>
              )}
            </Match>
            <Match when={is(of(), "call")}>
              {(x) => <Answer row={x().row} nth={x().nth} facts={facts()} q={props.q} />}
            </Match>
            <Match when={is(of(), "step")}>{(x) => <StepDetail step={x().step} facts={facts()} q={props.q} />}</Match>
          </Switch>
        </TabsPanel>
        <Show when={call()?.msgs.length ? call() : undefined}>
          {(c) => (
            <TabsPanel value="prompt" class="dbody">
              <Show when={view() === "prompt"}>
                <RequestView
                  compact
                  messages={c().msgs}
                  traces={c().trace}
                  tool={c().tool}
                  wrap={c().wrap}
                  wireError={c().wireError}
                  deliver={c().deliver}
                  q={props.q}
                  resolveDestination={whereOf}
                  onJump={jump}
                />
              </Show>
            </TabsPanel>
          )}
        </Show>
        <Show when={raw()}>
          <TabsPanel value="json" class="dbody">
            <Show when={view() === "json"}>
              <pre>{JSON.stringify(raw(), null, 2)}</pre>
            </Show>
          </TabsPanel>
        </Show>
      </div>
    </Tabs>
  )
}

const InspectBody = (props: { id: Id; q: string; onOpen: () => void }) => {
  const all = read(log)
  const view = read(card)
  const trace = createMemo(() => {
    all()
    return fetchTrace(props.id)
  })
  const detail = createMemo(() => {
    all()
    return fetchDetail(props.id)
  })
  const context = createMemo(() => {
    all()
    view()
    return fetchContext(props.id)
  })
  const node = createMemo((): Full | undefined => {
    const n = all().nodes.get(props.id)
    return n ? { ...n, ...detail() } : undefined
  })
  const cache = createMemo(() => cached(trace()))
  // the node's readings, drawn by the Record's own elements; only the fields (checks and clues are in the chain)
  const changes = createMemo(() => {
    const r = view()?.rules
    const n = node()
    return r && n ? fields(r, n, whens(view())) : []
  })
  const facts = createMemo((): Facts => ({
    beats: node()?.beats ?? [],
    checks: node()?.checks ?? [],
    must: node()?.brief.must ?? [],
    product: (id) => view()?.layer.products.find((p) => p.id === id),
    fields: (answers) => {
      const r = view()?.rules
      const paths = Object.entries(answers).flatMap(([q, o]) => {
        const x = r?.readouts?.find((x) => x.id === q)
        return (
          (x ? readoutOptions(x) : []).find((x) => x.id === o)?.do.flatMap((e) => ("path" in e ? [e.path] : [])) ?? []
        )
      })
      return [...new Set(paths)].map((p) => r?.fields.find((f) => f.path === p)?.label ?? p)
    },
  }))
  const lines = createMemo(() => {
    const n = node()
    return n
      ? chain(rows(trace(), n), {
          landed: !!(changes().length || n.events.length || n.changes.length || Object.keys(n.products).length),
          untold: context().playerCatalog.length > 0,
        })
      : []
  })
  // the picked line and the open branches hold on the node they were made on; another node starts from its own
  const [picked, setPicked] = createSignal<{ node: Id; line: string }>()
  const [unfold, setUnfold] = createSignal<{ node: Id; open: string[] }>()
  const opened = () => {
    const u = unfold()
    return u && u.node === props.id ? u.open : unfolded(lines())
  }
  const current = createMemo(() => {
    const p = picked()
    const found = p && p.node === props.id ? flat(lines()).find((l) => l.id === p.line) : undefined
    return found ?? flat(lines()).find((l) => l.id === landing(lines()))
  })
  const currentId = createMemo(() => current()?.id)
  const choose = (id: string) => setPicked({ node: props.id, line: id })
  // a query (or a node under one) keeps the picked line when it has marks, else picks the first that has
  createEffect(
    () => [props.q, props.id] as const,
    ([q]) => {
      if (!q) return
      untrack(() => {
        const now = current()
        if (now && lineHits(now, q)) return
        const first = flat(lines()).find((l) => lineHits(l, q))
        if (!first) return
        choose(first.id)
        setUnfold({ node: props.id, open: [...new Set([...opened(), ...above(lines(), first.id)])] })
      })
    },
  )
  // an element, not a bare <Show>: that is a value its parent reads, outside this boundary, and the page broke on it
  return (
    <div class="cols">
      <Show when={node()} fallback={<p class="dim">{t("inspector.noSuchNode")}</p>}>
        {(n) => (
          <>
            <section class="pane pipeline" aria-label={t("inspector.pipeline")}>
              <For each={["lookup", "direct"] as const}>
                {(stage) => (
                  <Show when={n().stages?.[stage]?.status === "failed"}>
                    <p class="dim m-0 px-2">
                      {t("readings.degraded", {
                        stage: t(stage === "lookup" ? "settings.stageLookup" : "settings.stageDirect"),
                      })}{" "}
                      · <StageFailure code={n().stages?.[stage]?.code} />
                    </p>
                  </Show>
                )}
              </For>
              {/* arrow keys read along the chain; a press or Enter is what opens the detail's tab on a phone */}
              <Tree
                class="chain"
                aria-label={t("inspector.pipeline")}
                activation="automatic"
                expandOnPress={false}
                value={currentId() ?? null}
                onValueChange={(id) => id && choose(id)}
                expanded={opened()}
                onExpandedChange={(open) => setUnfold({ node: props.id, open })}
                onAction={(id) => {
                  if (!opened().includes(id)) setUnfold({ node: props.id, open: [...opened(), id] })
                  props.onOpen()
                }}
              >
                <Lines
                  lines={lines()}
                  shown={{ facts: facts(), q: props.q, input: lineOf(n()), untold: context().playerCatalog.length }}
                />
              </Tree>
              <Show when={!trace().length}>
                <p class="dim m-0 px-2">{t("inspector.noCalls")}</p>
              </Show>
            </section>
            <section class="pane node" aria-label={t("inspector.detail")} data-selectable>
              <Show when={currentId() && `${props.id}/${currentId()}`} keyed>
                <Show when={current()}>
                  {(l) => (
                    <Detail
                      line={l()}
                      node={n()}
                      changes={changes()}
                      hooks={context().playerCatalog}
                      facts={facts()}
                      cache={cache()}
                      q={props.q}
                    />
                  )}
                </Show>
              </Show>
            </section>
          </>
        )}
      </Show>
    </div>
  )
}

/** The turn's totals in the head; nothing while they load, or when no calls are kept. */
const Sums = (props: { id: Id }) => {
  const all = read(log)
  const trace = createMemo(() => {
    all()
    return fetchTrace(props.id)
  })
  const sums = createMemo(() => totals(trace()))
  return (
    <span class="contents">
      <Show when={sums().calls}>
        <span class="sums">
          <Metrics ms={sums().ms} usage={sums()} cache={cached(trace())} />
        </span>
      </Show>
    </span>
  )
}

// The head is outside what loads: the way back, the node stepper and the phone's tabs are there at once, and a ui-sdk
// control that measures itself is never bound in a tree the page does not hold yet.
export const Inspect = (props: { id: Id }) => {
  const all = read(log)
  const line = read(path)
  const view = read(card)
  const [pane, setPane] = createSignal<"pipeline" | "node">("pipeline") // the phone's tab; "node" is the detail
  const [q, setQ] = createSignal("")
  const at = () => line().findIndex((n) => n.id === props.id) // -1: a sibling off the reading line
  const vs = createMemo(() => {
    const n = all().nodes.get(props.id)
    return n ? versions(all(), n) : { list: [], index: -1, varied: false }
  })
  const go = (d: number) => {
    const n = line()[at() + d]
    if (n) open({ inspect: n.id })
  }
  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const tag = (e.target as HTMLElement).tagName
      if (tag === "INPUT" || tag === "TEXTAREA") return
      if (e.key === "[") go(-1)
      else if (e.key === "]") go(1)
      else return
      e.preventDefault()
    }
    addEventListener("keydown", onKey)
    return () => removeEventListener("keydown", onKey)
  })
  return (
    <div class="inspect trace" data-pane={pane()}>
      <header class="top">
        <button class="icon" aria-label={t("common.backToStory")} onClick={close}>
          <Back />
        </button>
        <h1>{view()?.title}</h1>
        <span class="nodenav inline-flex items-center gap-0.5 p-0.5 rounded-base bg-alpha-1 whitespace-nowrap">
          <button class="icon" aria-label={t("inspector.prevNode")} disabled={at() <= 0} onClick={() => go(-1)}>
            <Prev />
          </button>
          <span class="px-2 text-ink-2 inline-flex gap-1">
            <b class="text-ink">{at() >= 0 ? t("common.turnN", { n: at() + 1 }) : `#${props.id}`}</b>
            <Show when={vs().list.length > 1}>
              <span class="v">
                {vs().index + 1}/{vs().list.length}
              </span>
            </Show>
          </span>
          <button
            class="icon"
            aria-label={t("inspector.nextNode")}
            disabled={at() < 0 || at() === line().length - 1}
            onClick={() => go(1)}
          >
            <Next />
          </button>
        </span>
        <span class="spacer" />
        <label class="search">
          <Clue aria-hidden="true" />
          <input
            type="search"
            enterkeyhint="search"
            aria-label={t("inspector.searchLabel")}
            placeholder={t("inspector.searchPlaceholder")}
            autocomplete="off"
            value={q()}
            onInput={(e) => !e.isComposing && setQ(e.currentTarget.value.trim())}
            onCompositionEnd={(e) => setQ(e.currentTarget.value.trim())}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return
              e.preventDefault()
              e.stopPropagation()
              setQ("")
              e.currentTarget.blur()
            }}
          />
        </label>
        <Errored fallback={null}>
          <Loading fallback={null}>
            <Sums id={props.id} />
          </Loading>
        </Errored>
        <span class="panes">
          <Segment
            small
            label={t("common.view")}
            value={pane()}
            options={[
              { value: "pipeline", label: t("inspector.pipeline") },
              { value: "node", label: t("inspector.detail") },
            ]}
            onPick={setPane}
          />
        </span>
      </header>
      <AsyncView>
        <InspectBody id={props.id} q={q()} onOpen={() => setPane("node")} />
      </AsyncView>
    </div>
  )
}
