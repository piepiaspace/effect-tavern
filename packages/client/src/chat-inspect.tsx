// A free chat turn's model requests (#352), the Inspector over the chat's reader: one per step of its tool loop, each
// the request as it left (the messages, drawn as the story's Inspector draws them), what came back, what it spent and
// why it ended. Its versions are a step away, so two siblings' requests read one after the other.
import { chatStats, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { createMemo, createSignal, onSettled, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { held } from "./chat-state.ts"
import { calls } from "./chat-wire.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { AsyncView } from "./async-view.tsx"
import { WindowTag } from "./budget-fields.tsx"
import { ChatFault } from "./chat-fault.tsx"
import { shown } from "./chat-view.ts"
import { copyText } from "./host.ts"
import { Tip } from "./tooltip.tsx"
import { Back, Next, Prev, Copy } from "./icons.tsx"
import { close, open } from "./pages.ts"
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

      <For
        each={list()}
        fallback={
          <Show when={records()}>
            <p class="none">{t("chat.noCalls")}</p>
          </Show>
        }
      >
        {(c) => (
          <section class="chat-call">
            <h2>
              {t("chat.step", { n: c.step + 1 })}
              <span class="meta">{c.model}</span>
              <span class="meta">{c.finishReason}</span>
              <Tip
                class="icon sm"
                label={t("chat.copyRequest", { n: c.step + 1 })}
                onClick={() => void copyText(shown(c.msgs))}
              >
                <Copy />
              </Tip>
            </h2>
            <div class="sums">
              <Metrics usage={c.usage} ms={c.ms} />
            </div>
            <Show when={c.fault}>{(f) => <ChatFault fault={f()} />}</Show>
            <RequestView messages={c.msgs} compact />
            <details class="chat-call-out">
              <summary>{t("chat.callOut")}</summary>
              <pre class="io">{shown(c.out)}</pre>
            </details>
          </section>
        )}
      </For>
    </div>
  )
}
