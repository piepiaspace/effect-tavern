// A free chat's versions side by side (#352): the siblings of one turn in columns, each with the run it was made with
// row by row (the rows on which they differ marked, a knob nobody touched said to be unsent) and its reply under it,
// so changing a setting and asking again reads as an experiment. On a narrow stage the columns scroll sideways, one at
// a time. A version is put on the line from its column.
import type { ChatTurn, ChatTurnStatus } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, For, Show } from "solid-js"
import { differing, replyText, snapshotRows } from "./chat-view.ts"
import { Prose } from "./prose.tsx"
import { t } from "./i18n.ts"

const unrecorded = (s: ChatTurnStatus) => (s === "supplied" ? t("chat.supplied") : t("chat.notRecorded"))

export const Compare = (props: {
  versions: readonly ChatTurn[]
  current: NodeId
  busy: boolean
  onPick: (index: number) => void
}) => {
  const diff = createMemo(() => differing(props.versions.map((v) => v.run)))
  return (
    <div class="chat-compare" role="group" aria-label={t("chat.compare")}>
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
            <Show when={v().run} fallback={<p class="unrun">{unrecorded(v().status)}</p>}>
              <dl class="snap">
                <For each={snapshotRows(v().run)} keyed={false}>
                  {(r) => (
                    <div class={{ differs: diff().has(r().key) }}>
                      <dt>{t(r().label)}</dt>
                      <dd class={{ unsent: !r().value }}>{r().value || t("chat.notSent")}</dd>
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
