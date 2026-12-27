// A free chat turn's model requests (#352), the Inspector over the chat's reader: one per step of its tool loop, each
// the request as it left (the messages, drawn as the story's Inspector draws them), what came back, what it spent and
// why it ended. Its versions are a step away, so two siblings' requests read one after the other.
import { chatStats, type ChatToolCallFact, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { createMemo, createSignal, onSettled, For, Show, untrack } from "solid-js"
import { read } from "./bridge.ts"
import { held } from "./chat-state.ts"
import { calls } from "./chat-wire.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { AsyncView } from "./async-view.tsx"
import { WindowTag } from "./budget-fields.tsx"
import { ChatFault } from "./chat-fault.tsx"
import { Digest, useNames } from "./chat-trace.tsx"
import { elapsed, shown } from "./chat-view.ts"
import { copyText } from "./host.ts"
import { Tip } from "./tooltip.tsx"
import { Back, Caret, Next, Prev, Copy, Warning } from "./icons.tsx"
import { close, open } from "./pages.ts"
import { omittedReasonLabel, omittedRows } from "./prompt-tree-state.ts"
import { splitStepPrefix } from "./chat-calls-diff.ts"
import { RequestView } from "./request-view.tsx"
import { t } from "./i18n.ts"

const fmt = (n: number) => n.toLocaleString("en-US")
const Metrics = (props: { usage: Usage; ms: number }) => (
  <>
    <span>{t("chat.elapsed", { ms: fmt(Math.round(props.ms)) })}</span>
    <span>
      {t("inspector.in")} {fmt(props.usage.input)}
    </span>
    <span>
      {t("inspector.out")} {fmt(props.usage.output)}
    </span>
    <Show when={props.usage.reasoning !== undefined}>
      <span>
        {t("inspector.reasoning")} {fmt(props.usage.reasoning!)}
      </span>
    </Show>
    <span>
      {t("inspector.cacheRead")} {fmt(props.usage.cacheRead)}
    </span>
    <span>
      {t("inspector.cacheWrite")} {fmt(props.usage.cacheWrite)}
    </span>
  </>
)

export const ChatCalls = (props: { node: NodeId }) => {
  const h = read(held)
  const conv = () => h()?.id
  const selected = createMemo(() => ({ node: props.node }))

  const turn = () => h()?.log.nodes.get(props.node)
  const versions = () => {
    const c = h()
    const n = turn()
    return c && n ? L.children(c.log, n.parent) : []
  }
  const index = () => versions().findIndex((v) => v.id === props.node)
  const step = (d: number) => {
    const to = versions()[index() + d]
    if (to) open({ calls: to.id })
  }
  return (
    <div class="status-page chat-calls">
      <header>
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1>{t("chat.calls")}</h1>
        <Show when={versions().length > 1}>
          <span class="siblings">
            <button
              type="button"
              class="icon"
              aria-label={t("app.prevVersion")}
              disabled={index() <= 0}
              onClick={() => step(-1)}
            >
              <Prev />
            </button>
            <span class="count">
              {index() + 1}/{versions().length}
            </span>
            <button
              type="button"
              class="icon"
              aria-label={t("app.nextVersion")}
              disabled={index() >= versions().length - 1}
              onClick={() => step(1)}
            >
              <Next />
            </button>
          </span>
        </Show>
      </header>
      <AsyncView>
        <Show when={conv()}>
          {(id) => (
            <Show when={selected()} keyed>
              {(item) => <Requests id={id()} node={item.node} turn={turn()} />}
            </Show>
          )}
        </Show>
      </AsyncView>
    </div>
  )
}

/** The calls a step's reply asked for, each with what the turn knows came of it. */
const callsIn = (out: unknown, turn: ChatTurn | undefined): ChatToolCallFact[] => {
  const facts = turn?.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : []))) ?? []
  if (!Array.isArray(out)) return []
  return (out as readonly { readonly content?: unknown }[])
    .flatMap((m) => (Array.isArray(m?.content) ? (m.content as readonly Record<string, unknown>[]) : []))
    .flatMap((p) => {
      const fact = p["type"] === "tool-call" && facts.find((f) => f.toolCallId === p["toolCallId"])
      return fact ? [fact] : []
    })
}
const ENDED: ReadonlySet<string | undefined> = new Set([undefined, "stop", "tool-calls"])

/** One model request on a line: the tools it asked for, its time, its tokens, and why it ended when that is not how a
 *  step ends. Opened, step 1 shows the full request; later steps fold the unchanged prefix carried from the previous
 *  step so only this step's added messages stand open by default (prefix drift surfaces immediately). */
const Step = (props: { call: ChatCall; prev?: ChatCall; turn: ChatTurn | undefined; alone: boolean }) => {
  const h = read(held)
  const c = () => props.call
  const tools = createMemo(() => callsIn(c().out, props.turn))
  const names = useNames()
  const split = createMemo(() => splitStepPrefix(props.prev?.msgs, c().msgs))
  const hasTrace = () => !!c().trace?.length
  const prefixTraces = createMemo(() => c().trace?.filter((tr) => tr.index < split().shared) ?? [])
  const deltaTraces = createMemo(() => c().trace?.filter((tr) => tr.index >= split().shared) ?? [])
  const prefixRange = () => (split().shared === 1 ? "#1" : `#1–#${split().shared}`)
  /** The place on the line of the last turn the window left out. */
  const cut = () => {
    const nodes = h()?.log.nodes
    const at = c().window?.cut.cutAfter
    if (at === undefined || !nodes?.has(at)) return undefined
    let n = 0
    for (let id: NodeId | null = at; id !== null; id = nodes.get(id)?.parent ?? null) n++
    return n
  }
  return (
    <Collapsible class="chat-call" defaultOpen={untrack(() => props.alone)}>
      <CollapsibleTrigger class="head">
        <span class="name">{t("chat.step", { n: c().step + 1 })}</span>
        <Show when={tools().length}>
          <Digest calls={tools()} names={names} />
        </Show>
        <span class="sums">
          <span>{elapsed(c().ms)}</span>
          <span>
            {t("inspector.in")} {fmt(c().usage.input)}
          </span>
          <span>
            {t("inspector.out")} {fmt(c().usage.output)}
          </span>
          <Show when={c().usage.cacheRead}>
            <span>
              {t("inspector.cacheRead")} {fmt(c().usage.cacheRead)}
            </span>
          </Show>
          <Show when={c().usage.cacheWrite}>
            <span>
              {t("inspector.cacheWrite")} {fmt(c().usage.cacheWrite)}
            </span>
          </Show>
          <Show when={split().diverged}>
            <span class="amiss">{t("chat.prefixChanged")}</span>
          </Show>
          <Show when={!ENDED.has(c().finishReason)}>
            <span class="amiss">{c().finishReason}</span>
          </Show>
          <Show when={c().fault}>
            <span class="amiss">{t("chat.call.failed")}</span>
          </Show>
        </span>
        <Caret class="caret" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel class="step">
        <Show when={c().fault}>{(f) => <ChatFault fault={f()} />}</Show>
        <div class="row">
          <span class="meta">{c().model}</span>
          <Tip
            class="icon sm"
            label={t("chat.copyRequest", { n: c().step + 1 })}
            onClick={() => void copyText(shown(c().msgs))}
          >
            <Copy />
          </Tip>
        </div>
        <Show when={cut()}>{(n) => <p class="cut-line">{t("chat.cutLine", { n: n() })}</p>}</Show>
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
                <Show when={hasTrace()} fallback={<RequestView messages={c().msgs.slice(0, split().shared)} compact />}>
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
        <details class="chat-call-out">
          <summary>{t("chat.callOut")}</summary>
          <pre class="io">{shown(c().out)}</pre>
        </details>
      </CollapsiblePanel>
    </Collapsible>
  )
}

const Requests = (props: { id: StoryId; node: NodeId; turn: ChatTurn | undefined }) => {
  const [records, setRecords] = createSignal<Awaited<ReturnType<typeof calls>>>()
  const [error, setError] = createSignal<Error>()
  onSettled(() => {
    const controller = new AbortController()
    void calls(props.id, props.node, controller.signal).then(setRecords, (cause: Error) => {
      if (!controller.signal.aborted) setError(cause)
    })
    return () => controller.abort()
  })
  const list = () => {
    if (error()) throw error()
    return records() ?? []
  }
  const total = createMemo(() => props.turn?.stats ?? (list().length ? chatStats(list()) : undefined))
  const omitted = createMemo(() => omittedRows(list()[0]?.omitted ?? []))
  return (
    <div class="status-body" data-selectable aria-busy={!records() ? "true" : undefined}>
      <Show when={total()}>
        {(stats) => (
          <div class="sums">
            <strong>{t("chat.steps", { n: stats().steps })}</strong>
            <Metrics ms={stats().ms} usage={stats().usage} />
            <Show when={list()[0]?.window}>{(w) => <WindowTag view={w()} />}</Show>
          </div>
        )}
      </Show>
      <Show when={props.turn?.run?.activeTools?.length}>
        <details class="chat-tools">
          <summary>
            {t("chat.set.tools")} {props.turn?.run?.activeTools?.length}
          </summary>
          <div>{props.turn?.run?.activeTools?.join("　")}</div>
        </details>
      </Show>
      <Show when={omitted().length > 0}>
        <Collapsible class="chat-omitted">
          <CollapsibleTrigger class="chat-omitted-head">
            <Next class="chev" aria-hidden="true" />
            <span>{t("promptTree.omittedTitle")}</span>
            <span class="tag">{omitted().length}</span>
          </CollapsibleTrigger>
          <CollapsiblePanel class="chat-omitted-body">
            <For each={omitted()} keyed={(row) => row.key}>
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
          </CollapsiblePanel>
        </Collapsible>
      </Show>

      <For
        each={list()}
        fallback={
          <Show when={records()}>
            <p class="none">{t("chat.noCalls")}</p>
          </Show>
        }
      >
        {(c, i) => (
          <Step call={c} prev={i() > 0 ? list()[i() - 1] : undefined} turn={props.turn} alone={list().length === 1} />
        )}
      </For>
    </div>
  )
}
