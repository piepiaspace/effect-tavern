// Objective model capability badges and limit summary from the models.dev directory (names.ts).
// Shows nothing for unknown models — never guesses capabilities from model IDs.
import { identify, type Named } from "@effect-tavern/provider/src/names.ts"
import { Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Eye, Model as Brain, Wrench } from "./icons.tsx"
import { nameTable } from "./library.ts"

export const formatTokens = (n: number): string => {
  if (n >= 1_000_000) {
    const m = n / (n % 1_048_576 === 0 ? 1_048_576 : 1_000_000)
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (n >= 1000) {
    const k = n % 1024 === 0 ? n / 1024 : Math.round(n / 1000)
    return `${k}K`
  }
  return String(n)
}

/** Objective capability glyphs from the models.dev directory: compact icon-only badges in model rows, or labeled chips
 *  inside the model settings dialog. */
export const ModelCapBadges = (props: { id: string; compact?: boolean }) => {
  const known = () => identify(read(nameTable)().names, props.id).known
  const hasAny = () => {
    const k = known()
    return Boolean(k && (k.reasoning || k.tools || k.vision))
  }
  return (
    <Show when={hasAny() ? known() : undefined}>
      {(k) => (
        <span
          class={
            props.compact
              ? "m-caps flex-none inline-flex items-center gap-1.5 text-ink-3"
              : "inline-flex flex-wrap items-center gap-1.5"
          }
        >
          <Show when={k().reasoning}>
            <span
              class={
                props.compact
                  ? "inline-flex items-center justify-center hover:text-ink-2"
                  : "tag inline-flex items-center gap-1"
              }
              data-tip={props.compact ? t("models.capReasoning") : undefined}
              aria-label={props.compact ? t("models.capReasoning") : undefined}
            >
              <Brain class="size-3.5" trigger="none" aria-hidden="true" />
              <Show when={!props.compact}>
                <span>{t("models.capReasoning")}</span>
              </Show>
            </span>
          </Show>
          <Show when={k().tools}>
            <span
              class={
                props.compact
                  ? "inline-flex items-center justify-center hover:text-ink-2"
                  : "tag inline-flex items-center gap-1"
              }
              data-tip={props.compact ? t("models.capTools") : undefined}
              aria-label={props.compact ? t("models.capTools") : undefined}
            >
              <Wrench class="size-3.5" trigger="none" aria-hidden="true" />
              <Show when={!props.compact}>
                <span>{t("models.capTools")}</span>
              </Show>
            </span>
          </Show>
          <Show when={k().vision}>
            <span
              class={
                props.compact
                  ? "inline-flex items-center justify-center hover:text-ink-2"
                  : "tag inline-flex items-center gap-1"
              }
              data-tip={props.compact ? t("models.capVision") : undefined}
              aria-label={props.compact ? t("models.capVision") : undefined}
            >
              <Eye class="size-3.5" trigger="none" aria-hidden="true" />
              <Show when={!props.compact}>
                <span>{t("models.capVision")}</span>
              </Show>
            </span>
          </Show>
        </span>
      )}
    </Show>
  )
}

export const ModelFactsBar = (props: { id: string; known: Named | undefined }) => {
  const hasFacts = () => {
    const k = props.known
    return Boolean(k && (k.reasoning || k.tools || k.vision || k.context))
  }
  return (
    <Show when={hasFacts() ? props.known : undefined}>
      {(k) => (
        <div class="flex flex-wrap items-center gap-1.5">
          <ModelCapBadges id={props.id} />
          <Show when={k().context}>
            {(n) => <span class="tag tabular-nums">{t("models.metaContext", { n: formatTokens(n()) })}</span>}
          </Show>
        </div>
      )}
    </Show>
  )
}
