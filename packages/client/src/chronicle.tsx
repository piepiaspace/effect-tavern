// Read-only retired-window story chronicle in the inspector: shows the entries injected into Zone 2 `<chronicle>`,
// clickable branch turn refs, and a single restrained status line when earlier entries were omitted or retired turns
// have not yet been organized.
import type { ChronicleProjection } from "@effect-tavern/runtime/src/context-engine/chronicle.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { PTEXT } from "./inspect-part.tsx"
import { KeepButton, TurnRefs } from "./notes.tsx"
import { Marked } from "./request-view.tsx"

/** Read-only header action for Chronicle: runs the shared dream pass when turns are pending. */
export const ChronicleActions = (props: {
  story: StoryId
  node: Pick<TurnDetail, "id" | "freshTurns" | "chronicle">
}) => (
  <KeepButton
    class="btn sm ms-auto"
    story={props.story}
    id={props.node.id}
    canKeep={props.node.freshTurns > 0 || (props.node.chronicle?.undreamtTurns ?? 0) > 0}
    label={t("chronicle.keep")}
  />
)

export const ChronicleList = (props: { chronicle: ChronicleProjection; q: string }) => {
  const status = createMemo(() => {
    const parts: string[] = []
    if (props.chronicle.omittedByBudget > 0) parts.push(t("chronicle.omitted", { n: props.chronicle.omittedByBudget }))
    if (props.chronicle.undreamtTurns > 0) parts.push(t("chronicle.undreamt", { n: props.chronicle.undreamtTurns }))
    return parts.join(" · ")
  })
  return (
    <div class="grid gap-3">
      <Show when={status()}>{(line) => <p class="dim m-0 text-footnote">{line()}</p>}</Show>
      <Show
        when={props.chronicle.entries.length}
        fallback={
          <Show when={!status()}>
            <p class="dim">{t("readings.none")}</p>
          </Show>
        }
      >
        <div class="grid gap-2">
          <For each={props.chronicle.entries} keyed={(e) => `${e.turnRefs.join(",")}:${e.text}`}>
            {(entry, i) => (
              <article class="grid gap-2 rounded-card bg-surface-2 shadow-1 px-4 py-3">
                <p class={PTEXT}>
                  <Marked text={entry().text} q={props.q} />
                </p>
                <Show when={entry().turnRefs.length}>
                  <div class="flex flex-wrap items-center gap-1">
                    <TurnRefs noteKey={t("chronicle.entry", { n: i() + 1 })} turnRefs={entry().turnRefs} />
                  </div>
                </Show>
              </article>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
