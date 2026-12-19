// The install's ceiling on the recent transcript (runtime budget.ts), on the settings page beside the main model: one
// positive whole number in place, written when it is committed (Enter or leaving the box), never while it is typed;
// emptied, the player keeps no ceiling. Untouched, the box holds the app's default. The line under it is what holds as
// `GET /budget` resolves it, nothing beside the history counted, asked again whenever the routing row or a provider
// changes; what a story's requests carry beside it is read where a request is (request-reading.tsx).
import { APP_DEFAULT_RECENT_TOKENS, type WindowBudget, type WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createEffect, createMemo, createSignal } from "solid-js"
import { read } from "./bridge.ts"
import { withBudget } from "./connections.ts"
import { t } from "./i18n.ts"
import { routed } from "./library.ts"
import { tokenCount } from "./request-reading.tsx"
import { req } from "./route.ts"
import { putRouting } from "./wire.ts"

const holds = (b: WindowBudget) =>
  b.binds === "player"
    ? t("budget.keeps", { tokens: tokenCount(b.ceiling!) })
    : b.binds === "model"
      ? t(b.player === null ? "budget.modelOnly" : "budget.heldByModel", { tokens: tokenCount(b.ceiling!) })
      : t("budget.none")

export const InstallBudget = (props: { setting: WindowSetting | undefined; onFail: () => void }) => {
  const [budget, setBudget] = createSignal<WindowBudget>()
  createEffect(read(routed), () => {
    let live = true
    req("GET /budget").then(
      (v) => live && setBudget(v.budget),
      () => live && setBudget(undefined),
    )
    return () => {
      live = false
    }
  })
  // a word, not the budget: each read of it is a new object
  const line = createMemo(() => {
    const b = budget()
    return b ? holds(b) : ""
  })
  const saved = () => (props.setting === undefined ? APP_DEFAULT_RECENT_TOKENS : props.setting.ceiling)
  // what the box shows: the saved ceiling, or what is typed over it until the next save lands
  const [shown, show] = createSignal(() => saved())
  const commit = (v: number | null) => {
    const ceiling = v === null ? null : Math.round(v)
    if (ceiling === saved()) return
    putRouting(withBudget({ ceiling })).catch(() => {
      show(saved())
      props.onFail()
    })
  }
  return (
    <>
      <span class="stage-head">{t("budget.title")}</span>
      <NumberInput
        class="budget-input"
        min={1}
        step={1}
        format={{ useGrouping: false }}
        value={shown()}
        onValueChange={(v) => show(v)}
        onValueCommit={commit}
      >
        <NumberInputGroup class="input-box budget-box">
          <NumberInputControl
            aria-label={t("budget.title")}
            placeholder={t("budget.unlimited")}
            enterkeyhint="done"
            class="tabular-nums"
          />
        </NumberInputGroup>
      </NumberInput>
      <p class="budget-holds">{line()}</p>
    </>
  )
}
