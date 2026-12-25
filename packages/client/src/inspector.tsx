import { DirectResult, From, FROM, Icon, Part, PTEXT, type Glyph } from "./inspect-part.tsx"
import { NoteActions, NoteList, RecalledNoteList } from "./notes.tsx"
import { polishTagDisplay } from "./polish-tag.ts"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/solid/tree"
import type { SourceView, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { SourceRef } from "@effect-tavern/runtime/src/trace.ts"
import { AsyncView } from "./async-view.tsx"
import { fetchDetail, fetchTrace, fetchContext } from "./wire.ts"
import { HI, LO, LOOKUP } from "@effect-tavern/runtime/src/decision.ts"
import { labels } from "@effect-tavern/runtime/src/phrase.ts"
import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  isPending,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js"
import { read } from "./bridge.ts"
import { copyText } from "./host.ts"
import {
  Back,
  Change,
  Chat,
  Check,
  Clue,
  Copy,
  Edit,
  EyeOff,
  Insert,
  Lightning,
  List,
  Model,
  Next,
  Play,
  Prev,
  Read,
  Record as RecordIcon,
  Reword,
  Status,
  Warning,
  Write as Feather,
} from "./icons.tsx"
import {
  above,
  allHits,
  asAsked,
  busy,
  cached,
  chain,
  committedValue,
  productValue,
  defaultView,
  digest,
  directed,
  flat,
  knownRole,
  labelOf,
  landing,
  lineHits,
  incompleteTrace,
  polishPairs,
  precheck,
  reasoning,
  recorded,
  recordedDeltas,
  recovered,
  rows,
  runCodeDetail,
  said,
  shownResult,
  shownValue,
  stepOps,
  totals,
  unfolded,
  type Call,
  type Facts,
  type Line,
  type Op,
  type Pill,
  type Recorded,
  type Row,
} from "./inspect.ts"
import { compiledOf } from "./card-state.ts"
import { KeyValues, Reading, Value } from "./readings.tsx"
import { Analyze, CallFault, StageFailure } from "./stage-failures.tsx"
import { SearchField, Segment, WrapMark } from "./controls.tsx"
import { Marked, RequestView } from "./request-view.tsx"
import { WindowTag } from "./budget-fields.tsx"
import { previewFromPlay, sourceDestination } from "./prompt-tree-state.ts"
import { channelOf, fields, lineOf, versions, whens, type Element } from "./record.ts"
import { openSettings } from "./settings-navigation.ts"
import { packs, stories } from "./library.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { card } from "./card-view.ts"
import { log, type Id } from "./turn-state.ts"
import { path } from "./reading-line.ts"
import { registry } from "./atom.ts"
import { close, editCard, open } from "./pages.ts"
import { t } from "./i18n.ts"
import { Tip } from "./tooltip.tsx"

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
const TRUNC = "min-w-0 truncate"
const UNDER = "under shrink-0 inline-flex items-center gap-0.5 text-warn text-caption"
const HITS = "hits shrink-0 px-1 rounded-pill bg-ink text-surface-1 font-mono text-caption"
const COL = "flex-1 min-h-0 flex flex-col"

/** The number slots: time, ↑ in, ↓ out, and the cache (read, or written when nothing was read) when the turn has
 *  any. */
const Slot = (p: { mark: string; value?: number }) => (
  <span class="empty:hidden">
    <Show when={p.value !== undefined}>
      <i class="not-italic opacity-70">{p.mark}</i>
      {fmt(p.value!)}
    </Show>
  </span>
)
const Metrics = (props: { ms?: number; usage?: Call["usage"]; cache: boolean }) => (
  <span class="metrics inline-flex shrink-0 gap-3 text-ink-3 font-mono text-caption whitespace-nowrap">
    <span class="empty:hidden">{props.ms === undefined ? "" : secs(props.ms)}</span>
    <Slot mark="↑" value={props.usage?.input} />
    <Slot mark="↓" value={props.usage?.output} />
    <Show when={props.cache}>
      <Show
        when={props.usage?.cacheRead || !props.usage?.cacheWrite}
        fallback={<Slot mark="+" value={props.usage?.cacheWrite ?? 0} />}
      >
        <Slot mark="↻" value={props.usage?.cacheRead || undefined} />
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
                : p.word === "motifs"
                  ? t("inspector.motifsCount", { n: p.n ?? 0 })
                  : p.word === "notes"
                    ? t("notes.count", { n: p.n ?? 0 })
                    : ""
  return (
    <For each={props.pills} keyed={false}>
      {(p) => <span class={{ tag: true, [p().tone ?? "plain"]: true }}>{p().text ?? word(p())}</span>}
    </For>
  )
}

const is = <T extends { kind: string }, K extends T["kind"]>(o: T, k: K) =>
  o.kind === k ? (o as Extract<T, { kind: K }>) : undefined

const STAGE = {
  lookup: Clue,
  direct: List,
  narrate: Feather,
  polish: Reword,
  record: Edit,
} as const
const opGlyph = (o: Op): Glyph => (o.error !== undefined ? Warning : Change)
const theaterGlyph = (f: Facts, id: string): Glyph => (f.product(id)?.surface === "composer" ? Insert : Play)
const glyphOf = (line: Line, facts: Facts): Glyph => {
  const of = line.of
  switch (of.kind) {
    case "input":
      return Chat
    case "untold":
      return EyeOff
    case "notes":
      return Read
    case "record":
      return RecordIcon
    case "step": {
      const ops = stepOps(of.step)
      return ops.some((o) => o.error !== undefined) ? Warning : ops[0] ? opGlyph(ops[0]) : Model
    }
    case "call": {
      const c = of.row.call
      if (c.via === "decision") return Status
      return c.product ? theaterGlyph(facts, c.product) : STAGE[c.phase]
    }
  }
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
  if (of.kind === "record" && of.rows.length) return { ms: busy(of.rows.map((r) => r.call)) }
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
            <Match when={is(op(), "code")}>
              {(o) => (
                <>
                  <span class={TRUNC}>
                    {o().mode === "commit"
                      ? t("inspector.codeCommit")
                      : o().mode === "inspect"
                        ? t("inspector.codeInspect")
                        : "code_run"}
                  </span>
                  <Show when={o().calls > 0}>
                    <span class="font-mono text-caption">×{o().calls}</span>
                  </Show>
                </>
              )}
            </Match>
            <Match when={is(op(), "op")}>
              {(o) => <span class={TRUNC}>{o().verb === "commit" ? t("inspector.codeCommit") : o().verb}</span>}
            </Match>
          </Switch>
          <Show when={op().error}>{(e) => <span class="font-mono text-caption">{e()}</span>}</Show>
        </span>
      )}
    </For>
  </span>
)

/** A direct call's job by the interface's word for it, or by the name it was filed under when the client knows none. */
const roleWord = (role: string) => (knownRole(role) ? t(`inspector.${role}`) : role)
/** A line's name: the stage by its phase id, a product by its shown name; a step is what it did. */
const Name = (props: { line: Line; facts: Facts }) => (
  <Switch>
    <Match when={props.line.of.kind === "input"}>{t("inspector.input")}</Match>
    <Match when={props.line.of.kind === "untold"}>{t("inspector.untold")}</Match>
    <Match when={props.line.of.kind === "notes"}>{t("notes.title")}</Match>
    <Match when={props.line.of.kind === "record"}>{props.line.of.kind}</Match>
    <Match when={is(props.line.of, "call")}>
      {(of) => (
        <>
          <Show
            when={of().row.call.product}
            fallback={of().row.phase === "record" ? t("inspector.settle") : of().row.phase}
          >
            {labelOf(props.facts, of().row.call.product!)}
          </Show>
          <Show when={of().role}>{(role) => <span class="tag font-normal">{roleWord(role())}</span>}</Show>
          <Show when={of().ord}>{(n) => <span class="text-ink-3 font-normal">{n()}</span>}</Show>
          <Show when={of().row.call.wrap}>
            <WrapMark />
          </Show>
        </>
      )}
    </Match>
    <Match when={is(props.line.of, "step")}>
      {(of) => {
        const ops = createMemo(() => stepOps(of().step))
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
  notes: number
}
/** The rest of a line: what its stage decided, in what room is left. */
const Summary = (props: { line: Line; facts: Facts; shown: Shown }) => {
  const head = createMemo(() => {
    const of = props.line.of
    return of.kind === "call" ? digest(of.row, props.facts) : undefined
  })
  return (
    <span class="sum flex-1 min-w-0 items-center gap-1 overflow-hidden text-ink-3 whitespace-nowrap">
      <Show when={trouble(props.line).under}>
        {(n) => (
          <span class={UNDER}>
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
        <Match when={props.line.of.kind === "notes"}>{props.shown.notes || ""}</Match>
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

const Lines = (props: { lines: readonly Line[]; shown: Shown }) => {
  const firstMeta = createMemo(() => props.lines.find((l) => l.of.kind === "untold" || l.of.kind === "notes")?.id)
  return (
    <For each={props.lines} keyed={(l) => l.id}>
      {(line) => {
        const facts = createMemo(() => factsFor(line(), props.shown.facts))
        const hits = createMemo(() => allHits(line(), props.shown.q))
        const cost = createMemo(() => spent(line()))
        return (
          <TreeItem value={line().id} class={line().id === firstMeta() ? "mt-2" : undefined}>
            <TreeItemLabel
              class={{
                "ln flex items-center gap-2 px-2 rounded-base cursor-pointer select-none": true,
                step: line().of.kind === "step",
                bad: trouble(line()).bad,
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
                <TreeGroup class="kids">
                  <Lines lines={kids()} shown={props.shown} />
                </TreeGroup>
              )}
            </Show>
          </TreeItem>
        )
      }}
    </For>
  )
}

// ───────── The detail ─────────

/** A settlement's answer: the events it named, then each value its draft wrote under its field's name. */
const Draft = (props: { of: Recorded; facts: Facts }) => {
  const deltas = createMemo(() => recordedDeltas(props.of, props.facts))
  return (
    <Show when={props.of.events.length || deltas().length}>
      <Part icon={Status} title={t("inspector.state")}>
        <Show when={props.of.events.length}>
          <div class="flex flex-wrap gap-1.5">
            <For each={props.of.events}>
              {(e) => <span class="tag h-auto whitespace-normal py-1 leading-snug">{e}</span>}
            </For>
          </div>
        </Show>
        <Show when={deltas().length ? deltas() : undefined}>
          {(ds) => (
            <dl class="m-0 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-y-1 gap-x-4 text-body leading-[1.55]">
              <For each={ds()} keyed={(d) => d.key}>
                {(d) => (
                  <>
                    <dt class="text-ink-3 wrap-anywhere">{d().key}</dt>
                    <dd class="m-0 whitespace-pre-wrap wrap-anywhere">{shownValue(d().now)}</dd>
                  </>
                )}
              </For>
            </dl>
          )}
        </Show>
      </Part>
    </Show>
  )
}
/** The 小剧场 a node or a call holds, each by its value. */
const Theaters = (props: { of: Readonly<Record<string, unknown>>; facts: Facts }) => (
  <For each={Object.entries(props.of).filter(([, v]) => v !== undefined && v !== "")} keyed={([id]) => id}>
    {(e) => (
      <Part
        icon={theaterGlyph(props.facts, e()[0])}
        title={labelOf(props.facts, e()[0])}
        from={props.facts.product(e()[0])?.from}
      >
        <Value value={e()[1]} schema={props.facts.product(e()[0])?.schema} />
      </Part>
    )}
  </For>
)

/** What one call answered. */
const Answer = (props: { row: Row; facts: Facts; q: string; node: Id }) => {
  const c = () => props.row.call
  const output = createMemo(() => committedValue(c().out))
  const decision = createMemo(() => precheck(c().out, props.row.phase))
  const value = () => productValue(c().product, output())
  return (
    <>
      <Show when={c().via !== "decision"}>
        <CallFault call={c()} node={props.node} />
      </Show>
      <Switch>
        <Match when={recorded(props.row)}>{(r) => <Draft of={r()} facts={props.facts} />}</Match>
        <Match when={directed(props.row)}>{(d) => <DirectResult of={d()} q={props.q} />}</Match>
        <Match when={incompleteTrace(c().out)}>
          {(trace) => (
            <div class="wrap-anywhere">
              <Pills pills={digest(props.row, props.facts).pills.filter((p) => p.tone)} /> {trace().reason}
              <Show when={trace().deliveredText}>
                {(text) => (
                  <p class={PTEXT}>
                    <Marked text={text()} q={props.q} />
                  </p>
                )}
              </Show>
            </div>
          )}
        </Match>
        <Match when={c().via === "decision"}>
          <div>
            <For each={decision().lines} keyed={false}>
              {(l) => {
                // A missing lookup band is a legacy trace. Keep its former threshold view while new rows carry bands.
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
                      {l().label}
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
            <Show when={decision().escalate && decision().fallback.length}>
              <section aria-label={t("inspector.fastFallback")} class="mt-3 text-body text-ink-2 wrap-anywhere">
                <span class="text-caption font-medium">{t("inspector.fastFallback")}</span>
                <For each={decision().fallback}>{(label) => <p class="m-0 ps-5">{label}</p>}</For>
              </section>
            </Show>
            <Show when={decision().error}>{(e) => <KeyValues of={{ error: e() }} />}</Show>
          </div>
        </Match>
        <Match when={typeof output() === "string"}>
          <p class={PTEXT}>
            <Marked text={output() as string} q={props.q} />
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
        <Match when={value()}>{(v) => <Theaters of={v()} facts={props.facts} />}</Match>
        <Match when={output()}>{(out) => <KeyValues of={out()} />}</Match>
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
      {(c) => {
        const rc = () => runCodeDetail(c())
        return (
          <Show
            when={rc()}
            fallback={
              <Part
                icon={c().result.ok ? Change : Warning}
                title={c().name === "commit" ? `${c().name} · ${t("inspector.codeCommit")}` : c().name}
              >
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
            }
          >
            {(detail) => (
              <Part
                icon={c().result.ok ? Change : Warning}
                title={
                  detail().kind === "commit"
                    ? `${c().name} · ${t("inspector.codeCommit")}`
                    : detail().kind === "inspect"
                      ? `${c().name} · ${t("inspector.codeInspect")}`
                      : c().name
                }
              >
                <Show when={detail().code}>
                  {(code) => (
                    <pre>
                      <Marked text={code()} q={props.q} />
                    </pre>
                  )}
                </Show>
                <Show when={detail().calls.length > 0}>
                  <div class="flex flex-col gap-1 py-1 text-caption font-mono text-ink-2">
                    <span class="text-ink-3">{t("inspector.hostCalls")}</span>
                    <For each={detail().calls} keyed={false}>
                      {(hc) => (
                        <div class="flex items-center justify-between gap-2">
                          <span class={{ truncate: true, "text-danger": hc().status !== "ok" }}>
                            {`host.${hc().name}`}
                          </span>
                          <span class="shrink-0 text-ink-3">
                            {`${
                              hc().status === "error"
                                ? `${t("inspector.failed")} · `
                                : hc().status === "cancelled"
                                  ? `${t("common.stopped")} · `
                                  : ""
                            }${Math.round(hc().ms)}ms`}
                          </span>
                        </div>
                      )}
                    </For>
                    <Show when={detail().decideUsage}>
                      {(du) => (
                        <div class="flex items-center justify-between gap-2 text-ink-3">
                          <span>{t("inspector.decideUsage")}</span>
                          <span>
                            ↑{du().input} ↓{du().output}
                          </span>
                        </div>
                      )}
                    </Show>
                  </div>
                </Show>
                <Show when={detail().console.length > 0}>
                  <div class="flex flex-col gap-0.5 py-1">
                    <span class="text-caption text-ink-3">{t("inspector.console")}</span>
                    <pre class="text-caption text-ink-2">
                      <Marked text={detail().console.join("\n")} q={props.q} />
                    </pre>
                  </div>
                </Show>
                <Show when={detail().error}>
                  {(err) => (
                    <pre class="back text-danger">
                      <Marked text={err()} q={props.q} />
                    </pre>
                  )}
                </Show>
                <Show when={detail().error === undefined && detail().value !== undefined}>
                  <pre class="back">
                    <Marked text={shownValue(detail().value)} q={props.q} />
                  </pre>
                </Show>
              </Part>
            )}
          </Show>
        )
      }}
    </For>
  </>
)

const whereOf = (source: SourceRef) => {
  const id = registry.get(card)?.id ?? activeOf(registry.get(tabs)).card
  return sourceDestination(source, {
    cardId: id,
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

const EventTag = (props: { of: string }) => (
  <span class="tag h-auto whitespace-normal py-1 leading-snug">{props.of}</span>
)
/** A source of the node's facts by name, an action's by its type. */
const sourceLabel = (s: SourceView): string =>
  s.act !== undefined
    ? t("inspector.sourceAct", { type: s.act })
    : t(
        s.kind === "pre"
          ? "inspector.sourcePre"
          : s.kind === "record"
            ? "inspector.sourceRecord"
            : s.kind === "setField"
              ? "inspector.sourceSetField"
              : "inspector.sourceMigrated",
      )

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
  const bare = () => !props.changes.length && !props.node.events.length && !Object.keys(props.node.theaters).length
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
        <Show when={is(of(), "notes") && read(stories)()?.current}>
          {(story) => <NoteActions story={story()} id={props.node.id} fresh={props.node.freshTurns > 0} />}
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
          <Tip label={t("inspector.copyJson")} class="icon" onClick={copy}>
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </Tip>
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
              <Show when={props.node.recalledNotes?.length}>
                <Part icon={Read} title={t("inspector.recalledNotes")}>
                  <RecalledNoteList id={props.node.id} notes={props.node.recalledNotes ?? []} q={props.q} />
                </Part>
              </Show>
              <Show when={props.node.activeKnots?.length}>
                <Part icon={List} title={t("inspector.storybook")}>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={props.node.activeKnots ?? []} keyed={(k) => k.id}>
                      {(k) => (
                        <span class="inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 max-w-full rounded-pill bg-alpha-1 px-2.5 py-1 text-footnote leading-snug text-ink wrap-anywhere">
                          <span>{k().title || k().id}</span>
                          <span class="shrink-0 text-caption text-ink-3">
                            {t(
                              k().kind === "start"
                                ? "inspector.knotStart"
                                : k().kind === "end"
                                  ? "inspector.knotEnd"
                                  : "inspector.knotBeat",
                            )}
                          </span>
                        </span>
                      )}
                    </For>
                  </div>
                </Part>
              </Show>
              <Show when={props.node.direction}>
                {(direction) => (
                  <Part icon={List} title={t("inspector.direction")}>
                    <p class={PTEXT}>{direction()}</p>
                  </Part>
                )}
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
            <Match when={is(of(), "notes") && read(stories)()?.current}>
              {(story) => <NoteList story={story()} id={props.node.id} notes={props.node.notes} q={props.q} />}
            </Match>
            <Match when={is(of(), "record")?.landed}>
              <For each={is(of(), "record")?.rows.filter((r) => r.status === "failed") ?? []} keyed={false}>
                {(r) => <CallFault call={r().call} node={props.node.id} />}
              </For>
              <Show when={props.changes.length || props.node.events.length}>
                <Part icon={Status} title={t("inspector.state")}>
                  <Show
                    when={props.node.sources.some((s) => s.kind !== "record" || s.dropped !== undefined)}
                    fallback={
                      <Show when={props.node.events.length}>
                        <div class="flex flex-wrap gap-1.5">
                          <For each={props.node.events}>{(e) => <EventTag of={e} />}</For>
                        </div>
                      </Show>
                    }
                  >
                    <For each={props.node.sources} keyed={false}>
                      {(s) => (
                        <div class="flex flex-wrap items-baseline gap-1.5">
                          <span class="text-caption text-ink-3">{sourceLabel(s())}</span>
                          <Show when={s().dropped !== undefined}>
                            <span class="text-caption text-ink-3">{t("inspector.sourceDropped")}</span>
                          </Show>
                          <For each={s().events}>{(e) => <EventTag of={e} />}</For>
                        </div>
                      )}
                    </For>
                  </Show>
                  <div class="record">
                    <For each={props.changes} keyed={false}>
                      {(el) => <Reading el={el()} />}
                    </For>
                  </div>
                </Part>
              </Show>
              <Theaters of={props.node.theaters} facts={facts()} />
              <Show when={bare()}>
                <p class="dim">{t("readings.none")}</p>
              </Show>
            </Match>
            <Match when={is(of(), "record")}>
              {(x) => (
                <For each={x().rows} keyed={false}>
                  {(r) => <Answer row={r()} facts={facts()} q={props.q} node={props.node.id} />}
                </For>
              )}
            </Match>
            <Match when={is(of(), "call")}>
              {(x) => <Answer row={x().row} facts={facts()} q={props.q} node={props.node.id} />}
            </Match>
            <Match when={is(of(), "step")}>{(x) => <StepDetail step={x().step} facts={facts()} q={props.q} />}</Match>
          </Switch>
        </TabsPanel>
        <Show when={call()?.msgs.length ? call() : undefined}>
          {(c) => (
            <TabsPanel value="prompt" class="dbody">
              <Show when={view() === "prompt"}>
                <Show when={c().window}>
                  {(w) => (
                    <div class="flex flex-wrap gap-1 select-none">
                      <WindowTag view={w()} />
                    </div>
                  )}
                </Show>
                <RequestView
                  compact
                  messages={c().msgs}
                  traces={c().trace}
                  tool={c().tool}
                  wrap={c().wrap}
                  cache={c().cache ?? (c().wrap ? "off" : undefined)}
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
  const currentStory = read(stories)
  const trace = createMemo(() => fetchTrace(props.id))
  const detail = createMemo(() => fetchDetail(props.id))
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
  // The Record renders the node's field changes.
  const changes = createMemo(() => {
    const v = view()
    const n = node()
    return v && n ? fields(compiledOf(v.state), n, whens(v)) : []
  })
  const facts = createMemo((): Facts => {
    const v = view()
    return {
      product: (id) => v?.layer.theaters.find((p) => p.id === id),
      label: labels(compiledOf(v?.state)),
    }
  })
  const lines = createMemo(() => {
    const n = node()
    return n
      ? chain(rows(trace(), n), {
          landed: !!(changes().length || n.events.length || Object.keys(n.theaters).length),
          untold: context().playerCatalog.length > 0,
          notes: true,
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
    <div class="cols" aria-busy={isPending(lines) ? "true" : "false"}>
      <Show when={node()} fallback={<p class="dim">{t("inspector.noSuchNode")}</p>}>
        {(n) => (
          <>
            <section class="pane pipeline" aria-label={t("inspector.pipeline")}>
              <Show when={n().stages?.lookup?.status === "failed"}>
                <p class="dim m-0 px-2">
                  {t("readings.degraded", { stage: t("settings.stageLookup") })} ·{" "}
                  <StageFailure code={n().stages?.lookup?.code} node={props.id} stage="lookup" />{" "}
                  <Analyze node={props.id} />
                </p>
              </Show>
              {/* arrow keys read along the chain; a press or Enter is what opens the detail's tab on a phone */}
              <Tree
                class="chain"
                aria-label={t("inspector.pipeline")}
                activation="automatic"
                value={currentId() ?? null}
                onValueChange={(id) => id && choose(id)}
                expanded={opened()}
                onExpandedChange={(open) => setUnfold({ node: props.id, open })}
                onAction={(id) => {
                  if (!flat(lines()).find((l) => l.id === id)?.kids) props.onOpen()
                }}
              >
                <Lines
                  lines={lines()}
                  shown={{
                    facts: facts(),
                    q: props.q,
                    input: lineOf(n()),
                    untold: context().playerCatalog.length,
                    notes: n().notes.length,
                  }}
                />
              </Tree>
              <Show when={!trace().length}>
                <p class="dim m-0 px-2">{t("inspector.noCalls")}</p>
              </Show>
            </section>
            <section class="pane node" aria-label={t("inspector.detail")} data-selectable>
              <Show when={currentId() && `${currentStory()?.current ?? ""}/${props.id}/${currentId()}`} keyed>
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
  const trace = createMemo(() => fetchTrace(props.id))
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
        <span class="nodenav inline-flex items-center gap-0.5 p-1 rounded-base bg-alpha-1 whitespace-nowrap">
          <Tip label={t("inspector.prevNode")} shortcut="[" class="icon" disabled={at() <= 0} onClick={() => go(-1)}>
            <Prev />
          </Tip>
          <span class="px-2 text-ink-2 inline-flex gap-1">
            <b class="text-ink">{at() >= 0 ? t("common.turnN", { n: at() + 1 }) : `#${props.id}`}</b>
            <Show when={vs().list.length > 1}>
              <span class="v">
                {vs().index + 1}/{vs().list.length}
              </span>
            </Show>
          </span>
          <Tip
            label={t("inspector.nextNode")}
            shortcut="]"
            class="icon"
            disabled={at() < 0 || at() === line().length - 1}
            onClick={() => go(1)}
          >
            <Next />
          </Tip>
        </span>
        <span class="spacer" />
        <SearchField
          class="search"
          value={q()}
          onInput={setQ}
          placeholder={t("inspector.searchPlaceholder")}
          label={t("inspector.searchLabel")}
        />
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
        <InspectBody id={props.id} q={q().trim()} onOpen={() => setPane("node")} />
      </AsyncView>
    </div>
  )
}
