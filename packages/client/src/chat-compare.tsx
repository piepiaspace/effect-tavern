// Show the model and what changed above each reply. A version is put on the line from its column.
import type { ChatTurn, ChatTurnStatus } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, For, Show, onSettled } from "solid-js"
import { comparisonRows, replyText } from "./chat-view.ts"
import { useNames } from "./chat-trace.tsx"
import { ChatArtifacts } from "./chat-thought-chain.tsx"
import { statusText } from "./chat-fault.tsx"
import { Prose } from "./prose.tsx"
import { t } from "./i18n.ts"

const unrecorded = (s: ChatTurnStatus) => (s === "supplied" ? t("chat.supplied") : t("chat.notRecorded"))

export const Compare = (props: {
  versions: readonly ChatTurn[]
  current: NodeId
  busy: boolean
  onPick: (index: number) => void
}) => {
  let grid: HTMLDivElement | undefined
  onSettled(() => {
    grid?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
    grid?.previousElementSibling?.scrollIntoView({ block: "nearest" })
  })
  const names = useNames()
  const columns = createMemo(() => comparisonRows(props.versions, names))
  return (
    <div ref={(el) => (grid = el)} class="chat-compare" role="group" aria-label={t("chat.compare")}>
      <For each={props.versions} keyed={(v) => v.id}>
        {(v, i) => (
          <article class="version-col" aria-current={v().id === props.current ? "true" : undefined}>
            <button
              type="button"
              class="btn sm ghost pick"
              disabled={props.busy || v().id === props.current}
              aria-label={t("chat.showVersion", { n: i() + 1 })}
              onClick={() => props.onPick(i())}
            >
              {i() + 1}/{props.versions.length}
            </button>
            <Show when={!v().run}>
              <p class="unrun">{unrecorded(v().status)}</p>
            </Show>
            <Show when={columns()[i()].length}>
              <dl class="snap" data-selectable>
                <For each={columns()[i()]} keyed={false}>
                  {(r) => (
                    <div class={{ differs: r().differs }}>
                      <dt>{t(r().label)}</dt>
                      <dd class={{ unsent: !r().value }}>
                        <span class="line-clamp-3">{r().value || t("chat.notSent")}</span>
                      </dd>
                    </div>
                  )}
                </For>
              </dl>
            </Show>
            <div class="flex flex-wrap gap-2 text-caption text-ink-3" data-selectable>
              <Show when={v().steps.some((s) => s.parts.some((p) => p.type === "tool-call"))}>
                <span>
                  {t("chat.toolCount", {
                    n: v().steps.reduce(
                      (count, step) => count + step.parts.filter((p) => p.type === "tool-call").length,
                      0,
                    ),
                  })}
                </span>
              </Show>
              {statusText(v())}
            </div>
            <ChatArtifacts turn={v()} />
            <div class="reply">
              <Prose text={replyText(v())} />
            </div>
          </article>
        )}
      </For>
    </div>
  )
}
