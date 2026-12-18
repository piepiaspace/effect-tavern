// The window's budget (runtime budget.ts): the player's ceiling in tokens beside what the narrate model holds, the
// lesser holding. One control for the install (settings) and a story (its writing page): left alone, a story takes the
// install's ceiling and the install the default; "model" leaves it to whatever the model holds.
import type { WindowSetting, WindowView } from "@effect-tavern/runtime/src/budget.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createEffect, createSignal, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"
import { req } from "./route.ts"
import { routing } from "./library.ts"

type Mode = "follow" | "tokens" | "model"
const modeOf = (s: WindowSetting | null | undefined): Mode => (!s ? "follow" : s.ceiling === null ? "model" : "tokens")
const K = 1000

/** Tokens as the window speaks of them: 48k, 984k, 1.5k. */
const tokensShort = (n: number) => (n >= K ? `${Math.round(n / 100) / 10}k` : String(n))

/** What holds the window and why, read where the budget is resolved (`GET /budget`). */
export const budgetLine = (view: WindowView) =>
  [
    t("budget.holds", { tokens: tokensShort(view.budget.ceiling) }),
    t(view.budget.binds === "model" ? "budget.byModel" : "budget.byPlayer"),
  ].join(" · ")

/** The window a preview resolved: its tokens of the ceiling, and the node it starts after. */
export const windowTag = ({ budget, cut }: WindowView) =>
  [
    t("promptTree.window", { tokens: tokensShort(cut?.tokens ?? 0), ceiling: tokensShort(budget.ceiling) }),
    ...(cut?.cutAfter !== undefined ? [t("promptTree.cutAfter", { n: cut.cutAfter })] : []),
  ].join(" · ")

export const BudgetField = (props: {
  label: string
  /** What leaving it alone is called here: the default, or the install's. */
  follow: string
  setting: WindowSetting | null | undefined
  /** Whose budget is resolved: a story's, or (null) the install's. */
  story: StoryId | null
  onPick: (setting: WindowSetting | undefined) => void
}) => {
  // read beside the page, not under a boundary: the line fills in when the answer lands and holds the last until then
  const [view, setView] = createSignal<WindowView>()
  createEffect(
    // asked again when the routing row (the narrate model, the install's ceiling) or this setting changes
    () => ({ story: props.story, routing: read(routing)(), setting: props.setting }),
    ({ story }) => {
      let live = true
      req("GET /budget", { story }).then(
        (v) => live && setView(v),
        () => live && setView(undefined),
      )
      return () => {
        live = false
      }
    },
  )
  const ceiling = () => props.setting?.ceiling
  const pick = (m: Mode) => {
    if (m === modeOf(props.setting)) return
    if (m === "follow") return props.onPick(undefined)
    if (m === "model") return props.onPick({ ceiling: null })
    // a ceiling starts at what holds now, so picking it moves nothing until the number does
    void req("GET /budget", { story: props.story }).then(({ budget }) =>
      props.onPick({ ceiling: Math.max(K, Math.round(budget.ceiling / K) * K) }),
    )
  }
  return (
    <div class="flex flex-col gap-2 min-w-0">
      <div class="flex items-center justify-between gap-3 min-w-0">
        <span class="stage-head truncate">{props.label}</span>
        <Segment
          small
          label={props.label}
          value={modeOf(props.setting)}
          options={[
            { value: "follow", label: props.follow },
            { value: "tokens", label: t("budget.ceiling") },
            { value: "model", label: t("budget.model") },
          ]}
          onPick={pick}
        />
      </div>
      <div class="flex items-center justify-between gap-3 min-h-[26px]">
        <span class="text-caption text-ink-3 tabular-nums">
          <Show when={view()}>{(v) => <>{budgetLine(v())}</>}</Show>
        </span>
        <Show when={ceiling()}>
          {(n) => (
            <NumberInput
              aria-label={t("budget.tokens", { label: props.label })}
              min={1}
              step={1}
              value={n() / K}
              onValueCommit={(v) => v !== null && v > 0 && props.onPick({ ceiling: Math.round(v * K) })}
            >
              <NumberInputGroup class="inline-flex items-center h-[26px] px-2 rounded-base bg-alpha-1 hairline focus-within:shadow-[inset_0_0_0_1.5px_var(--ring)]">
                <NumberInputControl
                  class="w-[5ch] p-0 border-0 bg-transparent text-ink text-footnote tabular-nums text-right outline-none"
                  aria-label={t("budget.tokens", { label: props.label })}
                  enterkeyhint="done"
                />
                <span class="text-caption text-ink-3" aria-hidden="true">
                  {t("budget.thousand")}
                </span>
              </NumberInputGroup>
            </NumberInput>
          )}
        </Show>
      </div>
    </div>
  )
}
