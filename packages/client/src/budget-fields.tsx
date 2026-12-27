// The recent transcript (runtime budget.ts): how much recent story text the narrator reads each turn; what came before
// stays whole in the story's record. The install's ceiling on it sits among the general settings: one positive whole
// number in place, written when it is committed (Enter, leaving the box, a step key let go), never while it is typed;
// emptied, the player keeps no ceiling. Untouched, the box holds the app's default. Commits run one after another
// (wire.ts `putBudget`); the box shows the newest while its write is on its way, then the ceiling as it stands. A window
// as cut (a preview's, a narrate call's) is a tag: its tokens of the ceiling, and the turn it starts after.
import type { WindowView } from "@effect-tavern/runtime/src/budget.ts"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createSignal } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { budget } from "./library.ts"
import { pendingTable } from "./pending.ts"
import { notify } from "./toast.tsx"
import { putBudget } from "./agent-wire.ts"

const K = 1000
/** Tokens as a tag speaks of them: 64k, 1.5k, 800. */
const tokensShort = (n: number) => (n >= K ? `${Math.round(n / 100) / 10}k` : String(n))

/** A window as cut, in a tag: its tokens of the ceiling and the turn it starts after. */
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
  return <span class="tag tabular-nums">{text()}</span>
}

/** What is typed over the box in one interaction, and what the box showed when it began (back there, nothing is). */
interface Typed {
  readonly value: number | null
  readonly from: number | null
}

const pending = pendingTable<number | null>()

export const InstallBudget = () => {
  const held = read(budget)
  const [typed, setTyped] = createSignal<Typed | null>(null)
  // the ceiling that stands: the newest commit still on its way, else the install's
  const standing = () => pending.shown("budget", held()?.ceiling ?? null)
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
    setTyped(null)
    void pending
      .ask("budget", ceiling, () => putBudget(ceiling))
      .then((ok) => {
        if (!ok) notify.error(t("common.saveFailed"))
      })
  }
  return (
    <div class="general-pref-line">
      <div class="flex flex-col flex-1 min-w-0">
        <span class="text-body font-medium text-ink">{t("budget.title")}</span>
        <span class="text-caption text-ink-3">{t("budget.hint")}</span>
      </div>
      <NumberInput
        class="budget-box"
        min={1}
        step={1}
        smallStep={1}
        disabled={!held()}
        format={{ useGrouping: false, maximumFractionDigits: 0 }}
        value={shown()}
        onValueChange={change}
        onValueCommit={commit}
      >
        <NumberInputGroup class="input-box">
          <NumberInputControl
            aria-label={t("budget.title")}
            placeholder={t("budget.unlimited")}
            enterkeyhint="done"
            class="tabular-nums"
          />
        </NumberInputGroup>
      </NumberInput>
    </div>
  )
}
