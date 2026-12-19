// The install's ceiling on the recent transcript (runtime budget.ts), on the settings page beside the main model: one
// positive whole number in place, written when it is committed (Enter, leaving the box, a step key let go), never while
// it is typed; emptied, the player keeps no ceiling. Untouched, the box holds the app's default. Each commit rides the
// routing queue like every other control on the page (wire.ts `putRouting`), judged there against the row the write
// before it left; the box shows a commit while its write is on its way, then the row as it stands. The line under it
// is the budget as `GET /budget` resolves it (the ceiling, and the context and reply cap the narrate model declares),
// asked again whenever the routing row or a provider changes; how a request fits them is read where a request is
// (request-reading.tsx).
import type { WindowBudget, WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createEffect, createMemo, createSignal } from "solid-js"
import { read } from "./bridge.ts"
import { recentCeiling, withBudget } from "./connections.ts"
import { t } from "./i18n.ts"
import { routed } from "./library.ts"
import { tokenCount } from "./request-reading.tsx"
import { req } from "./route.ts"
import { putRouting } from "./wire.ts"

/** The install's bounds: the player's ceiling on the recent transcript, and the narrate model's context and reply cap
 *  when it declares them (each request is held to both, request-reading.tsx). */
const holds = (b: WindowBudget) =>
  [
    b.player === null ? t("budget.none") : t("budget.keeps", { tokens: tokenCount(b.player) }),
    ...(b.model.context === null ? [] : [t("budget.context", { tokens: tokenCount(b.model.context) })]),
    ...(b.model.output === null ? [] : [t("budget.output", { tokens: tokenCount(b.model.output) })]),
  ].join(" · ")

/** A commit on its way through the routing queue, shown until its own write settles, whatever the others do. */
interface Edit {
  readonly ceiling: number | null
}
/** What is typed over the box in one interaction, and what the box showed when it began (back there, nothing is). */
interface Typed {
  readonly value: number | null
  readonly from: number | null
}

export const InstallBudget = (props: { setting: WindowSetting | undefined; onFail: () => void }) => {
  const [budget, setBudget] = createSignal<WindowBudget>()
  createEffect(read(routed), () => {
    let live = true
    req("GET /budget").then(
      (v) => live && setBudget(v),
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
  const [pending, setPending] = createSignal<readonly Edit[]>([])
  const [typed, setTyped] = createSignal<Typed | null>(null)
  // the ceiling that stands: the newest commit still on its way, else the row's
  const standing = () => {
    const on = pending().at(-1)
    return on ? on.ceiling : recentCeiling(props.setting)
  }
  const shown = () => {
    const now = typed()
    return now ? now.value : standing()
  }
  const change = (value: number | null) =>
    setTyped((now) => {
      const from = now ? now.from : standing()
      return value === from ? null : { value, from }
    })
  const commit = (ceiling: number | null) => {
    const edit: Edit = { ceiling }
    setTyped(null)
    setPending((on) => [...on, edit])
    putRouting(withBudget(ceiling))
      .catch(() => props.onFail())
      .finally(() => setPending((on) => on.filter((e) => e !== edit)))
  }
  return (
    <>
      <span class="stage-head">{t("budget.title")}</span>
      <NumberInput
        class="budget-input"
        min={1}
        step={1}
        smallStep={1}
        format={{ useGrouping: false, maximumFractionDigits: 0 }}
        value={shown()}
        onValueChange={change}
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
