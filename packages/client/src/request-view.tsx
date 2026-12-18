// Shared read-only Request Assembly Outline used by both Prompt Tree and Inspector.
// Default view is a compact outline (message order, cache breakpoints, role rewrites, prefill conflict, clickable source spans);
// full message prose expands on demand. Gracefully falls back to region-only view for legacy Inspector calls without `trace`.
import type { CacheMode, Message } from "@effect-tavern/provider/src/call.ts"
import type {
  DeliveryToolTrace,
  MessageTrace,
  SourceKind,
  SourceRef,
  WireErrorInfo,
  WrapTrace,
} from "@effect-tavern/runtime/src/trace.ts"
import { Dynamic } from "@solidjs/web"
import { createMemo, createSignal, For, Show, type Component } from "solid-js"
import {
  Card as CardIcon,
  Chat,
  Expand,
  Fold,
  Jump,
  Lightning,
  Next,
  Package,
  Settings,
  Template,
  User,
  Warning,
  Write,
} from "./icons.tsx"
import { WrapMark } from "./controls.tsx"
import { pattern, regions, textOf } from "./inspect.ts"
import {
  breakpointChars,
  messageText,
  toolParts,
  wrappedTexts,
  sliceSpanText,
  snippetOf,
  spanRows,
  sourceLabel,
  type SourceDestination,
} from "./prompt-tree-state.ts"
import { t, type Key } from "./i18n.ts"

const fmt = (n: number) => n.toLocaleString("en-US")

const KIND_LABEL: Record<SourceKind, Key> = {
  harness: "promptTree.kindHarness",
  pack: "promptTree.kindPack",
  local: "promptTree.kindLocal",
  card: "promptTree.kindCard",
  persona: "promptTree.kindPersona",
  hat: "promptTree.kindHat",
  story: "promptTree.kindStory",
  runtime: "promptTree.kindRuntime",
}

const BP_LABEL: Record<"head" | "summary" | "history", Key> = {
  head: "promptTree.bpHead",
  summary: "promptTree.bpSummary",
  history: "promptTree.bpHistory",
}

const DEST_LABEL: Record<NonNullable<SourceDestination["target"]>["kind"], Key> = {
  workshop: "promptTree.jumpWorkshop",
  pack: "promptTree.jumpPack",
  hat: "promptTree.jumpHat",
  persona: "promptTree.jumpPersona",
  inspect: "promptTree.jumpInspector",
  timeline: "promptTree.jumpTimeline",
}

const SOURCE_GLYPH: Record<SourceKind, Component<{ "aria-hidden"?: "true" }>> = {
  card: CardIcon,
  pack: Package,
  local: Write,
  hat: Template,
  persona: User,
  story: Chat,
  runtime: Lightning,
  harness: Settings,
}

const kindLabel = (k: SourceKind) => t(KIND_LABEL[k])
const bpLabel = (z: "head" | "summary" | "history") => t(BP_LABEL[z])
const destLabel = (dest: SourceDestination) =>
  !dest.ok ? "" : t(dest.target ? DEST_LABEL[dest.target.kind] : "promptTree.jumpEditor")

/** Text with every match of the (literal) query marked. */
export const Marked = (props: { text: string; q: string }) => {
  const parts = createMemo(() => (props.q ? props.text.split(pattern(props.q)) : [props.text]))
  return (
    <For each={parts()} keyed={false}>
      {(p, i) => (
        <Show when={i % 2} fallback={p()}>
          <mark>{p()}</mark>
        </Show>
      )}
    </For>
  )
}

const formatActual = (v: unknown): string => {
  if (v === undefined) return "—"
  return JSON.stringify(v) ?? "—"
}

const wireErrorText = (err: WireErrorInfo, deliver?: "text" | "tool"): string => {
  if (err.code !== "prefill_disallowed") return err.message
  return deliver === "tool" ? t("promptTree.diagDeliverNoPrefill") : t("promptTree.diagPrefillDisallowed")
}

// what a role or a source kind reads as among the tag tones
const TONE: Partial<Record<string, string>> = { user: "ok", assistant: "warn", tool: "strong", card: "ok", hat: "warn" }
const CHARS = "text-ink-3 text-caption shrink-0 font-mono"
const LABEL = "shrink-0 font-medium text-ink max-w-52 truncate"

const SourceKindGlyph = (props: { kind: SourceKind; title?: string }) => (
  <span class="rv-kind-ico" data-kind={props.kind} data-tip={props.title ?? kindLabel(props.kind)}>
    <Dynamic component={SOURCE_GLYPH[props.kind]} aria-hidden="true" />
  </span>
)

export const SourceDetailCard = (props: {
  source: SourceRef
  excerpt?: string
  destination?: SourceDestination
  onJump?: (source: SourceRef) => void
}) => {
  const [showRaw, setShowRaw] = createSignal(false)
  const hasRawDiff = () =>
    props.source.rawText !== undefined && props.excerpt !== undefined && props.source.rawText !== props.excerpt
  const metaParts = () => {
    const s = props.source
    const lbl = sourceLabel(s)
    const out: string[] = []
    if (s.packName && s.packName !== lbl) out.push(s.packName)
    if (s.hatName && s.hatName !== lbl) out.push(s.hatName)
    if (s.personaName && s.personaName !== lbl) out.push(s.personaName)
    if (s.fragmentId && s.fragmentId !== lbl) out.push(s.fragmentId)
    if (s.entryId && s.entryId !== lbl) out.push(s.entryId)
    if (s.hatSlot && s.hatSlot !== lbl) out.push(`${s.hatStage ?? "narrate"}.${s.hatSlot}`)
    if (s.path && s.path !== lbl && !out.includes(s.path)) out.push(s.path)
    if (s.nodeId !== undefined) out.push(`#${s.nodeId}${s.nodes && s.nodes.to !== s.nodeId ? `–#${s.nodes.to}` : ""}`)
    if (s.summaryRange) out.push(`#${s.summaryRange.from}–#${s.summaryRange.to}`)
    return out
  }
  return (
    <div class="flex flex-col pt-2 px-3 pb-3 gap-2">
      <div class="rv-detail-head flex items-center flex-wrap gap-2 select-none">
        <span class={["tag", TONE[props.source.kind]]}>
          <SourceKindGlyph kind={props.source.kind} />
          <span>{kindLabel(props.source.kind)}</span>
        </span>
        <Show when={metaParts().length}>
          <span class="text-ink-3 text-caption font-mono">{metaParts().join(" · ")}</span>
        </Show>
        <span class="rv-spacer" />
        <Show when={hasRawDiff()}>
          <button
            type="button"
            class="icon sm"
            aria-label={showRaw() ? t("promptTree.showExpanded") : t("promptTree.showRawTemplate")}
            aria-pressed={showRaw() ? "true" : "false"}
            data-tip={showRaw() ? t("promptTree.showExpanded") : t("promptTree.showRawTemplate")}
            onClick={() => setShowRaw((v) => !v)}
          >
            <Template aria-hidden="true" />
          </button>
        </Show>
        <Show when={props.destination?.ok && props.onJump}>
          <button
            type="button"
            class="btn sm rv-jump inline-flex items-center gap-1"
            onClick={(e) => {
              e.stopPropagation()
              props.onJump?.(props.source)
            }}
          >
            <span>{destLabel(props.destination!)}</span>
            <Jump class="size-4" aria-hidden="true" />
          </button>
        </Show>
      </div>
      <Show when={props.source.whenDetails?.length}>
        <div class="flex flex-col gap-1">
          <For each={props.source.whenDetails} keyed={false}>
            {(d) => (
              <div
                class={{
                  "flex items-baseline flex-wrap gap-2 py-1 px-2 rounded-base bg-alpha-1 text-caption": true,
                  "opacity-60": !!d().skipped,
                }}
              >
                <span
                  class={!d().skipped ? (d().passed ? "text-ok font-bold" : "text-danger font-bold") : undefined}
                  aria-hidden="true"
                >
                  {d().skipped ? "–" : d().passed ? "✓" : "✗"}
                </span>
                <span class="font-mono">{d().expr}</span>
                <Show when={!d().skipped}>
                  <span class="text-ink-3 font-mono">
                    {t("promptTree.actualValue", { v: formatActual(d().actual) })}
                  </span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.excerpt !== undefined}>
        <pre class="rv-excerpt scroller">{hasRawDiff() && showRaw() ? props.source.rawText : props.excerpt}</pre>
      </Show>
    </div>
  )
}

export interface RequestViewProps {
  messages: readonly Message[]
  traces?: readonly MessageTrace[]
  /** Tool delivery (#221): the delivery tool as sent, its fields' sources when known (a recorded call has none). */
  tool?: Pick<DeliveryToolTrace, "name" | "description" | "param"> & { sources?: DeliveryToolTrace["sources"] }
  /** The hat's wrap (#220): the wrapped messages' traces and their sections in `tool.description`; `messages` and
   *  `traces` are then the outer shell, after the tool in the order the model meets them. */
  wrap?: Pick<WrapTrace, "traces" | "sections" | "context">
  cache?: CacheMode
  wireError?: WireErrorInfo
  deliver?: "text" | "tool"
  q?: string
  compact?: boolean
  selectedKey?: string | null
  onSelectKey?: (key: string | null) => void
  expandedMessages?: readonly number[]
  onToggleExpand?: (index: number) => void
  resolveDestination?: (source: SourceRef) => SourceDestination
  onJump?: (source: SourceRef) => void
}

/** The expansion key of a wrapped message: below zero, apart from the outer messages' indices. */
export const wrappedExpandKey = (index: number) => -(index + 1)

export const RequestView = (props: RequestViewProps) => {
  const [localSelected, setLocalSelected] = createSignal<string | null>(null)
  const [localExpanded, setLocalExpanded] = createSignal<readonly number[]>([])

  const selectedKey = () => (props.onSelectKey ? (props.selectedKey ?? null) : localSelected())
  const toggleSelect = (key: string) => {
    const next = selectedKey() === key ? null : key
    if (props.onSelectKey) props.onSelectKey(next)
    else setLocalSelected(next)
  }

  const expandedList = () => (props.onToggleExpand ? (props.expandedMessages ?? []) : localExpanded())
  const isExpanded = (idx: number, text: string) => {
    if (expandedList().includes(idx)) return true
    if (props.q && text.toLowerCase().includes(props.q.toLowerCase())) return true
    return false
  }
  const toggleExpand = (idx: number) => {
    if (props.onToggleExpand) props.onToggleExpand(idx)
    else setLocalExpanded((list) => (list.includes(idx) ? list.filter((i) => i !== idx) : [...list, idx]))
  }

  const bpMap = createMemo(() => breakpointChars(props.traces ?? [], props.messages), {
    equals: (a, b) => a.size === b.size && [...a].every(([index, chars]) => b.get(index) === chars),
  })

  // the wrapped messages as the description carries them: each section's body, by its trace's index
  // (a refetch brings a new tool object with the same words: the same sections are the same answer)
  const wrapped = createMemo(() => (props.wrap && props.tool ? wrappedTexts(props.tool.description, props.wrap) : []), {
    equals: (a, b) => a.length === b.length && a.every((w, i) => w.trace === b[i].trace && w.text === b[i].text),
  })
  const wrappedText = createMemo(() => new Map(wrapped().map((w) => [w.trace.index, w.text])))
  const tool = createMemo(() => props.tool && toolParts(props.tool, props.wrap))

  /** One row of the tool: what it says, from where; opened, its source card (or its text alone, for a recorded call). */
  const ToolRow = (p: { id: string; label: string; text: string; source?: SourceRef; mono?: boolean }) => {
    const key = () => `tool:${p.id}`
    const open = () => selectedKey() === key()
    return (
      <div class={{ "rv-span-wrap rounded-base overflow-hidden": true, open: open() }}>
        <button
          type="button"
          class="rv-span-row"
          aria-expanded={open() ? "true" : "false"}
          onClick={() => toggleSelect(key())}
        >
          <Next class="rv-chev shrink-0" aria-hidden="true" />
          <Show when={p.source}>{(src) => <SourceKindGlyph kind={src().kind} />}</Show>
          <span class="shrink-0 font-medium text-ink max-w-52 truncate">{p.label}</span>
          <span class={{ "flex-1 min-w-0 text-ink-3 truncate": true, "font-mono": !!p.mono }}>{snippetOf(p.text)}</span>
          <span class="text-ink-3 text-caption shrink-0 font-mono">{fmt(p.text.length)}c</span>
        </button>
        <Show when={open()}>
          <Show
            when={p.source}
            fallback={
              <div class="flex flex-col pt-2 px-3 pb-3 gap-2">
                <pre class="rv-excerpt scroller">{p.text}</pre>
              </div>
            }
          >
            {(src) => (
              <SourceDetailCard
                source={src()}
                excerpt={p.text}
                destination={props.resolveDestination?.(src())}
                onJump={props.onJump}
              />
            )}
          </Show>
        </Show>
      </div>
    )
  }

  /** Messages as rows: the outer shell (`outer`: breakpoints and the wire's conflict), or the wrapped context. */
  const TraceRows = (p: {
    traces: readonly MessageTrace[]
    textAt: (tr: MessageTrace) => string
    prefix: "msg" | "wrap"
    expandAt: (index: number) => number
    outer?: boolean
  }) => (
    <For each={p.traces} keyed={(tr) => tr.index}>
      {(tr) => {
        const text = createMemo(() => p.textAt(tr()))
        const spans = createMemo(() => spanRows(tr().spans))
        const rewritten = () => tr().wiredRole !== undefined && tr().wiredRole !== tr().role
        const effectiveRole = () => tr().wiredRole ?? tr().role
        const conflict = () => !!p.outer && props.wireError?.messageIndex === tr().index
        const expanded = () => isExpanded(p.expandAt(tr().index), text())
        const wholeKey = () => `${p.prefix}:${tr().index}:whole`

        return (
          <>
            <article class={{ "rv-msg": true, conflict: conflict() }} data-role={effectiveRole()} data-zone={tr().zone}>
              <header class="flex items-center flex-wrap gap-2 py-1 px-2 select-none">
                <span class="text-ink-3 text-caption font-mono">#{tr().index + 1}</span>
                <span class="text-ink-2 text-caption font-medium font-mono">
                  {tr().zone === tr().subzone ? tr().zone : `${tr().zone} · ${tr().subzone}`}
                </span>
                <Show when={rewritten()} fallback={<span class={["tag", "mono", TONE[tr().role]]}>{tr().role}</span>}>
                  <span class="inline-flex items-center gap-1" data-tip={t("promptTree.roleRewritten")}>
                    <span class={["tag", "mono", TONE[tr().role]]}>{tr().role}</span>
                    <span class="text-ink-3 text-caption" aria-hidden="true">
                      →
                    </span>
                    <span class={["tag", "mono", TONE[tr().wiredRole ?? ""]]}>{tr().wiredRole}</span>
                  </span>
                </Show>
                <Show when={conflict()}>
                  <span class="tag bad">{t("promptTree.prefillConflict")}</span>
                </Show>
                <Show when={tr().partSummary?.reasoningCount}>
                  {(n) => <span class="tag">{t("promptTree.reasoningParts", { n: n() })}</span>}
                </Show>
                <Show when={tr().partSummary?.toolCallCount}>
                  {(n) => <span class="tag">{t("promptTree.toolCallParts", { n: n() })}</span>}
                </Show>
                <Show when={tr().partSummary?.toolResultCount}>
                  {(n) => <span class="tag">{t("promptTree.toolResultParts", { n: n() })}</span>}
                </Show>
                <span class="rv-spacer" />
                <span class="text-ink-3 text-caption shrink-0 font-mono">{fmt(text().length || tr().chars)}c</span>
                <button
                  type="button"
                  class="icon sm aria-pressed:bg-alpha-1 aria-pressed:text-ink"
                  aria-label={expanded() ? t("promptTree.collapseText") : t("promptTree.expandText")}
                  aria-pressed={expanded() ? "true" : "false"}
                  data-tip={expanded() ? t("promptTree.collapseText") : t("promptTree.expandText")}
                  onClick={() => toggleExpand(p.expandAt(tr().index))}
                >
                  <Show when={expanded()} fallback={<Expand aria-hidden="true" />}>
                    <Fold aria-hidden="true" />
                  </Show>
                </button>
              </header>

              <Show
                when={!expanded()}
                fallback={
                  <div class="pt-2 px-3 pb-3 rounded-base bg-surface-2">
                    <div class="font-mono text-footnote leading-[1.55] whitespace-pre-wrap wrap-anywhere text-ink">
                      <Marked text={text()} q={props.q ?? ""} />
                    </div>
                  </div>
                }
              >
                <div class="flex flex-col gap-0.5">
                  <Show
                    when={tr().spans.length > 0}
                    fallback={
                      <Show
                        when={tr().source}
                        fallback={<div class="p-2 text-ink-2 truncate">{snippetOf(text(), 180)}</div>}
                      >
                        {(src) => {
                          const open = () => selectedKey() === wholeKey()
                          return (
                            <div class={{ "rv-span-wrap rounded-base overflow-hidden": true, open: open() }}>
                              <button
                                type="button"
                                class="rv-span-row"
                                aria-expanded={open() ? "true" : "false"}
                                onClick={() => toggleSelect(wholeKey())}
                              >
                                <Next class="rv-chev shrink-0" aria-hidden="true" />
                                <SourceKindGlyph kind={src().kind} />
                                <span class={LABEL}>{sourceLabel(src())}</span>
                                <span class="flex-1 min-w-0 text-ink-3 truncate">{snippetOf(text())}</span>
                                <span class={CHARS}>{fmt(text().length || tr().chars)}c</span>
                              </button>
                              <Show when={open()}>
                                <SourceDetailCard
                                  source={src()}
                                  excerpt={text()}
                                  destination={props.resolveDestination?.(src())}
                                  onJump={props.onJump}
                                />
                              </Show>
                            </div>
                          )
                        }}
                      </Show>
                    }
                  >
                    <For each={spans()} keyed={(row) => row.key}>
                      {(row) => {
                        const sp = createMemo(() => row().item)
                        const key = () => `${p.prefix}:${tr().index}:span:${row().key}`
                        const open = () => selectedKey() === key()
                        const sliced = createMemo(() => sliceSpanText(text(), sp()))
                        const chars = () => Math.max(0, sp().end - sp().start)
                        return (
                          <div class={{ "rv-span-wrap rounded-base overflow-hidden": true, open: open() }}>
                            <button
                              type="button"
                              class="rv-span-row"
                              aria-expanded={open() ? "true" : "false"}
                              onClick={() => toggleSelect(key())}
                            >
                              <Next class="rv-chev shrink-0" aria-hidden="true" />
                              <SourceKindGlyph kind={sp().source.kind} />
                              <span class={LABEL}>{sourceLabel(sp().source)}</span>
                              <Show when={sp().source.whenText}>
                                {(w) => (
                                  <span class="tag clip ok mono" data-tip={w()}>
                                    ✓ {w()}
                                  </span>
                                )}
                              </Show>
                              <span class="flex-1 min-w-0 text-ink-3 truncate">{snippetOf(sliced())}</span>
                              <span class="text-ink-3 text-caption shrink-0 font-mono">{fmt(chars())}c</span>
                            </button>
                            <Show when={open()}>
                              <SourceDetailCard
                                source={sp().source}
                                excerpt={sliced()}
                                destination={props.resolveDestination?.(sp().source)}
                                onJump={props.onJump}
                              />
                            </Show>
                          </div>
                        )
                      }}
                    </For>
                  </Show>
                </div>
              </Show>
            </article>

            <Show when={p.outer && tr().breakpoint}>
              {(bp) => (
                <div class="rv-bp" data-tip={t("inspector.breakpoint")}>
                  <span>
                    {bpLabel(bp().zone)} · {fmt(bpMap().get(tr().index) ?? 0)}c
                    <Show when={bp().ttl}>{(ttl) => ` · ${t("promptTree.bpTtl", { ttl: ttl() })}`}</Show>
                  </span>
                </div>
              )}
            </Show>
          </>
        )
      }}
    </For>
  )

  return (
    <div class={{ "rv-root flex flex-col gap-3 text-footnote leading-body": true, compact: !!props.compact }}>
      <Show when={props.wireError}>
        {(err) => {
          const dest = () =>
            err().source && props.resolveDestination ? props.resolveDestination(err().source!) : undefined
          return (
            <div class="rv-wire-err flex items-start gap-2 p-3 rounded-card bg-danger-soft text-danger" role="alert">
              <Warning class="shrink-0 size-4 mt-0.5" aria-hidden="true" />
              <div class="flex flex-col flex-1 min-w-0 gap-0.5">
                <strong>
                  {t("promptTree.prefillConflictTitle", {
                    n: err().messageIndex + 1,
                    format: err().format ?? "narrative",
                  })}
                </strong>
                <p class="m-0 text-ink wrap-anywhere">{wireErrorText(err(), props.deliver)}</p>
              </div>
              <Show when={err().source && dest()?.ok && props.onJump}>
                <button type="button" class="btn sm" onClick={() => props.onJump?.(err().source!)}>
                  <span>{destLabel(dest()!)}</span>
                  <Jump class="size-4" aria-hidden="true" />
                </button>
              </Show>
            </div>
          )
        }}
      </Show>

      {/* the delivery tool first, as every vendor's request puts it before the messages; under the wrap the story
          context sits inside its description, between the description's own wording */}
      <Show when={tool()}>
        {(parts) => (
          <section class="rv-tool flex flex-col gap-1 hairline-strong" aria-label={t("promptTree.toolZone")}>
            <header class="flex items-center flex-wrap gap-2 py-1 px-2 select-none">
              <span class="text-ink-2 text-caption font-semibold">{t("promptTree.toolZone")}</span>
              <span class="tag strong mono">{parts().name}</span>
              <Show when={props.wrap}>
                <WrapMark />
              </Show>
              <span class="rv-spacer" />
              <span class="text-ink-3 text-caption shrink-0 font-mono">{fmt(parts().description.length)}c</span>
            </header>
            <div class="flex flex-col gap-0.5">
              <ToolRow
                id="name"
                label={t("promptTree.toolName")}
                text={parts().name}
                source={props.tool?.sources?.name}
                mono
              />
              <Show
                when={props.wrap}
                fallback={
                  <ToolRow
                    id="description"
                    label={t("promptTree.toolDescription")}
                    text={parts().description}
                    source={props.tool?.sources?.description}
                  />
                }
              >
                <Show when={parts().before}>
                  <ToolRow
                    id="before"
                    label={t("promptTree.toolDescription")}
                    text={parts().before}
                    source={props.tool?.sources?.description}
                  />
                </Show>
                <div class="rv-wrapped" role="group" aria-label={t("promptTree.wrappedContext")}>
                  <div class="flex items-center gap-2 px-1 text-ink-2 text-caption font-semibold select-none">
                    <span>{t("promptTree.wrappedContext")}</span>
                    <span class="rv-spacer" />
                    <span class="text-ink-3 text-caption shrink-0 font-mono">{fmt(parts().context.length)}c</span>
                  </div>
                  <div class="rv-list flex flex-col gap-3">
                    <TraceRows
                      traces={wrapped().map((w) => w.trace)}
                      textAt={(tr) => wrappedText().get(tr.index) ?? ""}
                      prefix="wrap"
                      expandAt={wrappedExpandKey}
                    />
                  </div>
                </div>
                <Show when={parts().after}>
                  <ToolRow
                    id="after"
                    label={t("promptTree.toolDescription")}
                    text={parts().after}
                    source={props.tool?.sources?.description}
                  />
                </Show>
              </Show>
              <ToolRow
                id="param"
                label={t("promptTree.toolParam")}
                text={parts().param}
                source={props.tool?.sources?.param}
              />
            </div>
          </section>
        )}
      </Show>
      <Show when={props.cache === "off" || props.wrap}>
        <div class="rv-bp off" data-tip={t(props.wrap ? "promptTree.cacheOffWhy" : "promptTree.cacheOffConnection")}>
          <span>{t("promptTree.cacheOff")}</span>
        </div>
      </Show>
      <Show when={props.wrap}>
        <div class="px-2 text-ink-2 text-caption font-semibold select-none">{t("promptTree.outerMessages")}</div>
      </Show>

      <Show
        when={props.traces && props.traces.length > 0}
        fallback={
          /* Legacy Inspector records without `trace`: render classic region + message view */
          <div class="rv-legacy">
            <For each={regions(props.messages)} keyed={false}>
              {(r) => (
                <>
                  <For each={r().msgs} keyed={false}>
                    {(m) => (
                      <div class="msg" data-role={m().role}>
                        <span class="flex items-center gap-1 font-mono text-caption text-ink-3">{m().role}</span>
                        <div class="whitespace-pre-wrap wrap-anywhere leading-[1.6]">
                          <Marked text={textOf(m())} q={props.q ?? ""} />
                        </div>
                      </div>
                    )}
                  </For>
                  <Show when={r().breakpoint && props.cache !== "off"}>
                    <div class="bp" data-tip={t("inspector.breakpoint")}>
                      {r().name} {fmt(r().chars)}c
                    </div>
                  </Show>
                </>
              )}
            </For>
          </div>
        }
      >
        <div class="rv-list flex flex-col gap-3">
          <TraceRows
            traces={props.traces!}
            textAt={(tr) => messageText(props.messages[tr.index])}
            prefix="msg"
            expandAt={(i) => i}
            outer
          />
        </div>
      </Show>
    </div>
  )
}
