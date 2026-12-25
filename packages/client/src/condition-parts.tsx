// A condition's parts as they read where it was asked (runtime trace.ts `ConditionDetail`): each whether it held, and
// the value it read beside it; a part never reached is only dimmed. The request outline (request-view.tsx) and a tried
// storyline (chat-trace-world.tsx) explain a condition the same way.
import type { ConditionDetail } from "@effect-tavern/runtime/src/trace.ts"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"

const formatActual = (v: unknown): string => (v === undefined ? "—" : (JSON.stringify(v) ?? "—"))

export const ConditionParts = (props: {
  parts: readonly (Pick<ConditionDetail, "expr" | "passed" | "skipped"> & { readonly actual?: unknown })[]
}) => (
  <div class="flex flex-col gap-1">
    <For each={props.parts} keyed={false}>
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
          <span>{d().expr}</span>
          <Show when={!d().skipped}>
            <span class="text-ink-3 tabular-nums">{t("promptTree.actualValue", { v: formatActual(d().actual) })}</span>
          </Show>
        </div>
      )}
    </For>
  </div>
)
