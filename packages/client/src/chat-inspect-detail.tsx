// Right-pane detail views for a free chat turn's model requests (#352): a step's delta-first request (with
// collapsible carried prefix and drift alert), its structured return content, raw JSON, active tools, and omitted items.
import type { ChatToolCallFact, ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { read } from "./bridge.ts"
import { held } from "./chat-state.ts"
import { ChatFault } from "./chat-fault.tsx"
import { elapsed, shown } from "./chat-view.ts"
import { splitStepPrefix } from "./chat-calls-diff.ts"
import { copyText } from "./host.ts"
import { t } from "./i18n.ts"
import { Change, Check, Copy, EyeOff, Model, Next, Tool, Warning } from "./icons.tsx"
import { callTitle, Icon, Part, PTEXT } from "./inspect-part.tsx"
import { omittedReasonLabel, type omittedRows } from "./prompt-tree-state.ts"
import { RequestView } from "./request-view.tsx"
import { Tip } from "./tooltip.tsx"

const fmt = (n: number) => n.toLocaleString("en-US")
type StepTab = "prompt" | "result" | "json"

const Slot = (p: { mark: string; value?: number }) => (
  <span class="empty:hidden">
    <Show when={p.value !== undefined}>
      <i class="not-italic opacity-70">{p.mark}</i>
      {fmt(p.value!)}
    </Show>
  </span>
)

const StepMetrics = (props: { ms: number; usage: Usage }) => (
  <span class="metrics inline-flex shrink-0 gap-3 text-ink-3 text-caption whitespace-nowrap">
    <span>{elapsed(props.ms)}</span>
    <Slot mark="↑" value={props.usage.input} />
    <Slot mark="↓" value={props.usage.output} />
    <Show when={props.usage.cacheRead > 0}>
      <Slot mark="↻" value={props.usage.cacheRead} />
    </Show>
    <Show when={props.usage.cacheWrite > 0}>
      <Slot mark="+" value={props.usage.cacheWrite} />
    </Show>
  </span>
)

export const callsIn = (out: unknown, turn: ChatTurn | undefined): ChatToolCallFact[] => {
  const facts = turn?.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : []))) ?? []
  if (!Array.isArray(out)) return []
  return (out as readonly { readonly content?: unknown }[])
    .flatMap((m) => (Array.isArray(m?.content) ? (m.content as readonly Record<string, unknown>[]) : []))
    .flatMap((p) => {
      const fact = p["type"] === "tool-call" && facts.find((f) => f.toolCallId === p["toolCallId"])
      return fact ? [fact] : []
    })
}

type OutPart =
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool-call"; id: string; name: string; input: unknown; fact?: ChatToolCallFact }

const extractOutParts = (out: unknown, turn: ChatTurn | undefined): OutPart[] | undefined => {
  if (!Array.isArray(out) || out.length === 0) return undefined
  const facts = turn?.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : []))) ?? []
  const parts: OutPart[] = []
  for (const item of out) {
    if (!item || typeof item !== "object" || !("role" in item)) return undefined
    const content = (item as { content?: unknown }).content
    if (typeof content === "string") {
      if (content) parts.push({ kind: "text", text: content })
      continue
    }
    if (!Array.isArray(content)) continue
    for (const p of content) {
      if (!p || typeof p !== "object") continue
      const rec = p as Record<string, unknown>
      if (rec["type"] === "reasoning" && typeof rec["text"] === "string" && rec["text"]) {
        parts.push({ kind: "reasoning", text: rec["text"] })
      } else if (rec["type"] === "text" && typeof rec["text"] === "string" && rec["text"]) {
        parts.push({ kind: "text", text: rec["text"] })
      } else if (rec["type"] === "tool-call" && typeof rec["toolName"] === "string") {
        const id = typeof rec["toolCallId"] === "string" ? rec["toolCallId"] : `${rec["toolName"]}-${parts.length}`
        const fact = facts.find((f) => f.toolCallId === rec["toolCallId"])
        parts.push({ kind: "tool-call", id, name: rec["toolName"], input: rec["input"], fact })
      }
    }
  }
  return parts.length ? parts : undefined
}

const factOutput = (fact: ChatToolCallFact | undefined): { text?: string; bad?: boolean } => {
  if (!fact) return {}
  if (fact.error) return { text: `${fact.error.code}: ${fact.error.message}`, bad: true }
  if (!fact.output) return {}
  if (fact.output.storage === "inline") return { text: shown(fact.output.value) }
  return { text: [fact.output.head, fact.output.tail].filter(Boolean).join("\n…\n") }
}

const StepResult = (props: { call: ChatCall; turn: ChatTurn | undefined }) => {
  const parts = createMemo(() => extractOutParts(props.call.out, props.turn))
  return (
    <>
      <Show when={props.call.fault}>{(f) => <ChatFault fault={f()} />}</Show>
      <Show when={parts()} fallback={<pre class="io">{shown(props.call.out)}</pre>}>
        {(list) => (
          <For each={list()} keyed={false}>
            {(part) => (
              <Switch>
                <Match when={part().kind === "reasoning"}>
                  <Part icon={Model} title={t("inspector.reasoning")}>
                    <p class={[PTEXT, "text-ink-2"]}>{(part() as Extract<OutPart, { kind: "reasoning" }>).text}</p>
                  </Part>
                </Match>
                <Match when={part().kind === "text"}>
                  <p class={PTEXT}>{(part() as Extract<OutPart, { kind: "text" }>).text}</p>
                </Match>
                <Match when={part().kind === "tool-call"}>
                  {() => {
                    const tc = () => part() as Extract<OutPart, { kind: "tool-call" }>
                    const out = createMemo(() => factOutput(tc().fact))
                    const bad = () =>
                      tc().fact?.status === "failed" ||
                      tc().fact?.status === "denied" ||
                      tc().fact?.status === "aborted"
                    return (
                      <Part icon={bad() ? Warning : Change} title={callTitle(tc().name)}>
                        <pre>{shown(tc().input)}</pre>
                        <Show when={out().text}>
                          {(text) => <pre class={{ back: true, "text-danger": !!out().bad }}>{text()}</pre>}
                        </Show>
                      </Part>
                    )
                  }}
                </Match>
              </Switch>
            )}
          </For>
        )}
      </Show>
    </>
  )
}

export const StepDetail = (props: { call: ChatCall; prev?: ChatCall; turn: ChatTurn | undefined }) => {
  const h = read(held)
  const c = () => props.call
  const [tab, setTab] = createSignal<StepTab>("prompt")
  const [copied, setCopied] = createSignal(false)
  const split = createMemo(() => splitStepPrefix(props.prev?.msgs, c().msgs), {
    equals: (a, b) =>
      a.shared === b.shared &&
      a.prevCount === b.prevCount &&
      a.diverged === b.diverged &&
      a.sharedChars === b.sharedChars &&
      a.deltaCount === b.deltaCount,
  })
  const hasTrace = () => !!c().trace?.length
  const sameArray = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((v, i) => v === b[i])
  const prefixTraces = createMemo(() => c().trace?.filter((tr) => tr.index < split().shared) ?? [], {
    equals: sameArray,
  })
  const deltaTraces = createMemo(() => c().trace?.filter((tr) => tr.index >= split().shared) ?? [], {
    equals: sameArray,
  })
  const prefixRange = () => (split().shared === 1 ? "#1" : `#1–#${split().shared}`)
  const cut = () => {
    const nodes = h()?.log.nodes
    const at = c().window?.cut.cutAfter
    if (at === undefined || !nodes?.has(at)) return undefined
    let n = 0
    for (let id: NodeId | null = at; id !== null; id = nodes.get(id)?.parent ?? null) n++
    return n
  }
  const copy = () => {
    const text = tab() === "prompt" ? shown(c().msgs) : JSON.stringify(c(), null, 2)
    void copyText(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  const hasTools = () => callsIn(c().out, props.turn).length > 0
  const glyph = () => (c().fault || split().diverged ? Warning : hasTools() ? Change : Model)
  return (
    <Tabs class="flex-1 min-h-0 flex flex-col" value={tab()} onValueChange={(v) => v && setTab(v)}>
      <header class="dhead">
        <Icon of={glyph()} />
        <h2 class="min-w-0 m-0 inline-flex items-center gap-1 overflow-hidden text-heading font-semibold whitespace-nowrap">
          {t("chat.step", { n: c().step + 1 })}
        </h2>
        <Show when={c().model}>{(m) => <span class="meta min-w-0 truncate">{m()}</span>}</Show>
        <StepMetrics ms={c().ms} usage={c().usage} />
      </header>
      <div class="dtabs justify-between">
        <TabsList aria-label={t("common.view")}>
          <TabsTab value="prompt">{t("inspector.prompt")}</TabsTab>
          <TabsTab value="result">{t("inspector.result")}</TabsTab>
          <TabsTab value="json">{t("inspector.json")}</TabsTab>
        </TabsList>
        <Tip
          label={tab() === "prompt" ? t("chat.copyRequest", { n: c().step + 1 }) : t("inspector.copyJson")}
          class="icon"
          onClick={copy}
        >
          <Show when={copied()} fallback={<Copy />}>
            <Check />
          </Show>
        </Tip>
      </div>
      <div class="dscroll scroller flex-1 min-h-0 overflow-y-auto overscroll-contain">
        <TabsPanel value="prompt" class="dbody">
          <Show when={c().fault}>{(f) => <ChatFault fault={f()} />}</Show>
          <Show when={cut()}>{(n) => <p class="cut-line">{t("chat.cutLine", { n: n() })}</p>}</Show>
          <Show when={c().observations}>
            {(obs) => (
              <p class="cut-line">
                {t("chat.observationsSummary", {
                  count: obs().count,
                  nodes: obs().nodeIds.length,
                  tokens: obs().tokens,
                  max: obs().maxTokens,
                })}
                <Show when={obs().omittedByBudget > 0}>
                  {t("chat.observationsOmitted", { n: obs().omittedByBudget })}
                </Show>
              </p>
            )}
          </Show>
          <Show when={split().prevCount > 0} fallback={<RequestView messages={c().msgs} traces={c().trace} compact />}>
            <Show when={split().diverged}>
              <div class="chat-prefix-warn" role="status">
                <Warning class="ico" aria-hidden="true" />
                <span>
                  {split().shared === c().msgs.length
                    ? t("chat.prefixShortened", { n: split().shared, prev: split().prevCount })
                    : t("chat.prefixDiverged", { n: split().shared + 1, prev: split().prevCount })}
                </span>
              </div>
            </Show>
            <Show when={split().shared > 0}>
              <Collapsible class="chat-prefix">
                <CollapsibleTrigger class="chat-prefix-head">
                  <Next class="chev" aria-hidden="true" />
                  <span class="label">{t("chat.carriedPrefix", { step: (props.prev?.step ?? c().step - 1) + 1 })}</span>
                  <span class="range">{prefixRange()}</span>
                  <Show when={!split().diverged && split().deltaCount === 0}>
                    <span class="tag soft">{t("chat.identicalPrefix")}</span>
                  </Show>
                  <span class="chars">{fmt(split().sharedChars)}c</span>
                </CollapsibleTrigger>
                <CollapsiblePanel class="chat-prefix-body">
                  <Show
                    when={hasTrace()}
                    fallback={<RequestView messages={c().msgs.slice(0, split().shared)} compact />}
                  >
                    <RequestView messages={c().msgs} traces={prefixTraces()} compact />
                  </Show>
                </CollapsiblePanel>
              </Collapsible>
            </Show>
            <Show when={split().deltaCount > 0}>
              <Show when={hasTrace()} fallback={<RequestView messages={c().msgs.slice(split().shared)} compact />}>
                <RequestView messages={c().msgs} traces={deltaTraces()} compact />
              </Show>
            </Show>
          </Show>
        </TabsPanel>
        <TabsPanel value="result" class="dbody">
          <Show when={tab() === "result"}>
            <StepResult call={c()} turn={props.turn} />
          </Show>
        </TabsPanel>
        <TabsPanel value="json" class="dbody">
          <Show when={tab() === "json"}>
            <pre>{JSON.stringify(c(), null, 2)}</pre>
          </Show>
        </TabsPanel>
      </div>
    </Tabs>
  )
}

export const ToolsDetail = (props: { tools: readonly string[] }) => (
  <div class="flex-1 min-h-0 flex flex-col">
    <header class="dhead">
      <Tool aria-hidden="true" />
      <h2 class="min-w-0 m-0 inline-flex items-center gap-1 overflow-hidden text-heading font-semibold whitespace-nowrap">
        {t("chat.set.tools")}
      </h2>
      <span class="meta">{props.tools.length}</span>
    </header>
    <div class="dscroll scroller flex-1 min-h-0 overflow-y-auto overscroll-contain">
      <div class="dbody">
        <div class="chat-tools-grid">
          <For each={props.tools}>{(name) => <span class="tag">{name}</span>}</For>
        </div>
      </div>
    </div>
  </div>
)

export const OmittedDetail = (props: { items: ReturnType<typeof omittedRows> }) => (
  <div class="flex-1 min-h-0 flex flex-col">
    <header class="dhead">
      <EyeOff aria-hidden="true" />
      <h2 class="min-w-0 m-0 inline-flex items-center gap-1 overflow-hidden text-heading font-semibold whitespace-nowrap">
        {t("promptTree.omittedTitle")}
      </h2>
      <span class="meta">{props.items.length}</span>
    </header>
    <div class="dscroll scroller flex-1 min-h-0 overflow-y-auto overscroll-contain">
      <div class="dbody">
        <div class="chat-omitted-list">
          <For each={props.items} keyed={(row) => row.key}>
            {(row) => {
              const item = () => row().item
              return (
                <div class="chat-omitted-item">
                  <div class="chat-omitted-row">
                    <span class="tag">{item().category}</span>
                    <span class="label">{item().label ?? item().id}</span>
                    <span class="tag soft">{omittedReasonLabel(item().reason)}</span>
                  </div>
                  <Show when={item().detail}>{(detail) => <p class="detail">{detail()}</p>}</Show>
                </div>
              )
            }}
          </For>
        </div>
      </div>
    </div>
  </div>
)
