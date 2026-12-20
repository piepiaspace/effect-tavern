// A free chat turn's model requests (#352), the Inspector over the chat's reader: one per step of its tool loop, each
// the request as it left (the messages, drawn as the story's Inspector draws them), what came back, what it spent and
// why it ended. Its versions are a step away, so two siblings' requests read one after the other.
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { held } from "./chat-state.ts"
import { calls } from "./chat-wire.ts"
import { chatFailure, shown } from "./chat-view.ts"
import { Back, Next, Prev } from "./icons.tsx"
import { close, open } from "./pages.ts"
import { RequestView } from "./request-view.tsx"
import { t } from "./i18n.ts"

export const ChatCalls = (props: { node: NodeId }) => {
  const h = read(held)
  const conv = () => h()?.id
  const list = createMemo(() => {
    const id = conv()
    return id === undefined ? Promise.resolve([]) : calls(id, props.node)
  })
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
      <div class="status-body">
        <For each={list()} fallback={<p class="none">{t("chat.noCalls")}</p>}>
          {(c) => (
            <section class="chat-call">
              <h2>
                {t("chat.step", { n: c.step + 1 })}
                <span class="meta">
                  {[c.model, t("chat.elapsed", { ms: Math.round(c.ms) }), c.finishReason].filter(Boolean).join(" · ")}
                </span>
              </h2>
              <div class="flex flex-wrap gap-x-3 text-caption text-ink-2 tabular-nums">
                <span>
                  {t("inspector.in")} {c.usage.input}
                </span>
                <span>
                  {t("inspector.out")} {c.usage.output}
                </span>
                <Show when={c.usage.reasoning !== undefined}>
                  <span>
                    {t("inspector.reasoning")} {c.usage.reasoning}
                  </span>
                </Show>
                <span>
                  {t("inspector.cacheRead")} {c.usage.cacheRead}
                </span>
                <span>
                  {t("inspector.cacheWrite")} {c.usage.cacheWrite}
                </span>
              </div>
              <Show when={c.fault}>{(f) => <p class="error-line">{chatFailure(f())}</p>}</Show>
              <RequestView messages={c.msgs} compact />
              <details class="chat-call-out">
                <summary>{t("chat.callOut")}</summary>
                <pre class="io">{shown(c.out)}</pre>
              </details>
            </section>
          )}
        </For>
      </div>
    </div>
  )
}
