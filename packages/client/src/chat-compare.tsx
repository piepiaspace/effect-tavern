// Show the model and what changed above each reply. A version is put on the line from its column.
import type { ChatTurn, ChatTurnStatus } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, For, Show, onSettled } from "solid-js"
import { comparisonRows, replyText } from "./chat-view.ts"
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
  const columns = createMemo(() => comparisonRows(props.versions))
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
              <dl class="snap">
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
            <div class="reply">
              <Prose text={replyText(v())} />
            </div>
          </article>
        )}
      </For>
    </div>
  )
}
