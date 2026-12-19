// The recent transcript (runtime budget.ts): how much recent story text the narrator reads each turn; what came before
// stays whole in the story's record. The install's ceiling on it sits on the settings page beside the main model: one
// positive whole number in place, written when it is committed (Enter, leaving the box, a step key let go), never while
// it is typed; emptied, the player keeps no ceiling. Untouched, the box holds the app's default. Each commit rides the
// routing queue like every other control on the page (wire.ts `putRouting`), judged there against the row the write
// before it left; the box shows a commit while its write is on its way, then the row as it stands, and the line under it
// says the same in words. A window as cut (a preview's, a narrate call's) is a tag: its tokens of the ceiling, and the
// turn it starts after.
import type { WindowSetting, WindowView } from "@effect-tavern/runtime/src/budget.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createSignal } from "solid-js"
import { recentCeiling, withBudget } from "./connections.ts"
import { t } from "./i18n.ts"
import { putRouting } from "./wire.ts"

const K = 1000
/** Tokens as a tag speaks of them: 64k, 1.5k, 800. */
const tokensShort = (n: number) => (n >= K ? `${Math.round(n / 100) / 10}k` : String(n))
const tokenCount = (n: number) => n.toLocaleString("en-US")

/** A window as cut, in a tag: its tokens of the ceiling, whose ceiling and the turns before it on hover. */
export const WindowTag = (props: { view: WindowView }) => {
  const text = () => {
    const { budget, cut } = props.view
    const tokens = tokensShort(cut.tokens)
    return [
      budget.ceiling === null
        ? t("budget.window", { tokens })
        : t("budget.windowOf", { tokens, ceiling: tokensShort(budget.ceiling) }),
      ...(cut.cutAfter !== undefined ? [t("budget.cutAfter", { n: cut.cutAfter })] : []),
    ].join(" · ")
  }
  const tip = () => {
    const { budget, cut } = props.view
    return [
      t(budget.from === "install" ? "budget.byPlayer" : "budget.byDefault"),
      ...(cut.outside ? [t("budget.outside", { n: cut.outside })] : []),
    ].join(" · ")
  }
  return (
    <span class="tag tabular-nums" data-tip={tip()}>
      {text()}
    </span>
  )
}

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
  const [pending, setPending] = createSignal<readonly Edit[]>([])
  const [typed, setTyped] = createSignal<Typed | null>(null)
  // the ceiling that stands: the newest commit still on its way, else the row's
  const standing = () => {
    const on = pending().at(-1)
    return on ? on.ceiling : recentCeiling(props.setting)
  }
  const line = () => {
    const n = standing()
    return n === null ? t("budget.none") : t("budget.keeps", { tokens: tokenCount(n) })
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
