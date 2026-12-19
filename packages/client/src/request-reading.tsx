// A narrate request's reading (#350), in the Prompt Tree over the request a preview prepared and in the Inspector over
// the one a call sent, as the one request preparation made it (runtime budget.ts `RequestReading`): its input by part,
// estimated from characters, beside the provider's own count once it was sent, and the recent transcript it carried:
// the player's ceiling (none and 0 apart), whether the model's context cut it further, how many earlier turns it left
// out, and how far a request with nothing left to cut still passes the context.
import type { RequestReading as Reading, WindowBudget } from "@effect-tavern/runtime/src/budget.ts"
import { inputTotal, type InputComposition } from "@effect-tavern/runtime/src/composition.ts"
import { For, Show } from "solid-js"
import { t, type Key } from "./i18n.ts"

export const tokenCount = (n: number) => n.toLocaleString("en-US")

const PARTS: readonly [keyof InputComposition, Key][] = [
  ["head", "reading.part.head"],
  ["history", "reading.part.history"],
  ["turn", "reading.part.turn"],
  ["tail", "reading.part.tail"],
  ["tool", "reading.part.tool"],
]

/** The arithmetic behind the model's cut: its context, less the reply's cap and the rest of the request. */
const roomTip = (b: WindowBudget, input: InputComposition) => {
  if (b.model.context === null) return undefined
  const [reply, rest] = [b.model.output ?? 0, inputTotal(input) - input.history]
  return t("reading.roomTip", {
    context: tokenCount(b.model.context),
    reply: tokenCount(reply),
    rest: tokenCount(rest),
    room: tokenCount(Math.max(0, b.model.context - reply - rest)),
  })
}

const LINE = "flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 text-caption text-ink-3 tabular-nums select-none"
const NUM = "text-ink-2"

export const RequestReading = (props: { reading: Reading; reported?: number | undefined }) => {
  const input = () => props.reading.input
  const w = () => props.reading.window
  return (
    <div class="flex flex-col gap-1" role="group" aria-label={t("reading.title")}>
      <div class={LINE}>
        <span class={NUM} data-tip={t("reading.estimatedTip")}>
          {t("reading.estimated", { tokens: tokenCount(inputTotal(input())) })}
        </span>
        <Show when={props.reported}>
          {(n) => (
            <span class={NUM} data-tip={t("reading.reportedTip")}>
              {t("reading.reported", { tokens: tokenCount(n()) })}
            </span>
          )}
        </Show>
        <For each={PARTS.filter(([k]) => input()[k] > 0)} keyed={([k]) => k}>
          {(part) => (
            <span>
              {t(part()[1])} <span class={NUM}>{tokenCount(input()[part()[0]])}</span>
            </span>
          )}
        </For>
      </div>
      <div class={LINE}>
        <Show when={w().budget.player !== null} fallback={<span>{t("reading.unbound")}</span>}>
          <span>
            {t("reading.ceiling", {
              tokens: tokenCount(w().budget.player ?? 0),
              by: t(w().budget.from === "install" ? "reading.byPlayer" : "reading.byDefault"),
            })}
          </span>
        </Show>
        <Show when={w().cut.binds === "model"}>
          <span data-tip={roomTip(w().budget, input())}>{t("reading.byModel")}</span>
        </Show>
        <Show when={w().cut.outside}>{(n) => <span>{t("reading.outside", { n: n() })}</span>}</Show>
        <Show when={w().fit.over}>
          {(n) => <span class="text-danger">{t("reading.over", { tokens: tokenCount(n()) })}</span>}
        </Show>
      </div>
    </div>
  )
}
