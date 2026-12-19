// The recent transcript's budget (runtime budget.ts): the player's ceiling in tokens beside the room the narrate model
// leaves for history, the lesser holding. One control for the install (settings): left alone, the app's default ceiling;
// "model" sets none, leaving it to the model's room (or, a model that declares no context, to nothing). What holds is
// read where the budget is resolved: a story's off its view (`CardView.window`), read again with its plan; the
// install's from `GET /budget`, asked again whenever the routing row or a provider changes.
import { APP_DEFAULT_RECENT_TOKENS, type WindowSetting, type WindowView } from "@effect-tavern/runtime/src/budget.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createEffect, createSignal, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"
import { req } from "./route.ts"
import { providers, routing } from "./library.ts"

type Mode = "follow" | "tokens" | "model"
const modeOf = (s: WindowSetting | null | undefined): Mode => (!s ? "follow" : s.ceiling === null ? "model" : "tokens")
const K = 1000

/** Tokens as the window speaks of them: 48k, 984k, 1.5k. */
const tokensShort = (n: number) => (n >= K ? `${Math.round(n / 100) / 10}k` : String(n))

/** What holds the window and why, as the server resolved it: no ceiling at all keeps the whole epoch. */
export const budgetLine = ({ budget: b }: WindowView) =>
  b.ceiling === null
    ? t("budget.whole")
    : [
        t("budget.holds", { tokens: tokensShort(b.ceiling) }),
        t(b.binds === "model" ? "budget.byModel" : "budget.byPlayer"),
      ].join(" · ")

/** The window a preview resolved: its tokens (of the ceiling, when there is one), and the node it starts after. */
export const windowTag = ({ budget, cut }: WindowView) =>
  [
    budget.ceiling === null
      ? t("promptTree.windowWhole", { tokens: tokensShort(cut?.tokens ?? 0) })
      : t("promptTree.window", { tokens: tokensShort(cut?.tokens ?? 0), ceiling: tokensShort(budget.ceiling) }),
    ...(cut?.cutAfter !== undefined ? [t("promptTree.cutAfter", { n: cut.cutAfter })] : []),
  ].join(" · ")

const BudgetField = (props: {
  label: string
  /** What leaving it alone is called here: the default, or the install's. */
  follow: string
  setting: WindowSetting | null | undefined
  /** The budget as resolved for it; none until it has been read. */
  view: WindowView | undefined
  onPick: (setting: WindowSetting | undefined) => void
}) => {
  const ceiling = () => props.setting?.ceiling
  const pick = (m: Mode) => {
    if (m === modeOf(props.setting)) return
    if (m === "follow") return props.onPick(undefined)
    if (m === "model") return props.onPick({ ceiling: null })
    // a ceiling starts at what holds now, so picking it moves nothing until the number does
    const holds = props.view?.budget.ceiling ?? APP_DEFAULT_RECENT_TOKENS
    props.onPick({ ceiling: Math.max(K, Math.round(holds / K) * K) })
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
          <Show when={props.view}>{(v) => <>{budgetLine(v())}</>}</Show>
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

/** The install's ceiling on the settings page, its budget asked again whenever the routing row (the narrate pair, the
 *  install's ceiling) or the providers (what a model holds) change; the line holds the last answer until the next. */
export const InstallBudget = (props: {
  setting: WindowSetting | undefined
  onPick: (s: WindowSetting | undefined) => void
}) => {
  const [view, setView] = createSignal<WindowView>()
  createEffect(
    () => ({ routing: read(routing)(), providers: read(providers)() }),
    () => {
      let live = true
      req("GET /budget").then(
        (v) => live && setView(v),
        () => live && setView(undefined),
      )
      return () => {
        live = false
      }
    },
  )
  return (
    <BudgetField
      label={t("budget.title")}
      follow={t("budget.default")}
      setting={props.setting}
      view={view()}
      onPick={props.onPick}
    />
  )
}
