// A narrate request's input as read beside it (#350), in the Prompt Tree over the request a preview assembled and in
// the Inspector over the one a call sent: its tokens by part, estimated from characters (runtime composition.ts), the
// provider's own count once it was sent, and the recent transcript it carried (budget.ts `WindowView`): what it kept,
// how many earlier turns it left out, and which bound held it. Each is the request's own reading, cut over everything
// it carries beside its history; a story's view reads the window over its standing cost alone (`CardView.window`), so
// only a request ever shows one.
import type { WindowBudget, WindowView } from "@effect-tavern/runtime/src/budget.ts"
import { inputComposition, type InputComposition } from "@effect-tavern/runtime/src/composition.ts"
import { For, Show } from "solid-js"
import { t, type Key } from "./i18n.ts"
import type { Call, Message } from "./inspect.ts"
import { wrappedTexts } from "./prompt-tree-state.ts"

export const tokenCount = (n: number) => n.toLocaleString("en-US")

const PARTS: readonly [keyof InputComposition, Key][] = [
  ["head", "reading.part.head"],
  ["history", "reading.part.history"],
  ["turn", "reading.part.turn"],
  ["tail", "reading.part.tail"],
  ["tool", "reading.part.tool"],
]

/** A sent call's input by part, read off its messages and their traces; none for a call that kept no traces. Under the
 *  wrap the wrapped messages are read out of the tool's description, where they were sent. */
export const sentComposition = (c: Call): InputComposition | undefined => {
  if (!c.trace?.length) return undefined
  const wrapped: Message[] = []
  if (c.wrap && c.tool)
    for (const w of wrappedTexts(c.tool.description, c.wrap)) wrapped[w.trace.index] = { role: "user", content: w.text }
  return inputComposition({
    messages: c.msgs,
    traces: c.trace,
    ...(c.tool && { tool: c.tool }),
    ...(c.wrap && { wrap: { ...c.wrap, messages: wrapped } }),
  })
}

const binder = (b: WindowBudget) =>
  t(b.binds === "model" ? "reading.byModel" : b.from === "install" ? "reading.byPlayer" : "reading.byDefault")

/** The arithmetic behind the model's room, when it is what holds. */
const roomTip = (b: WindowBudget) =>
  b.binds !== "model" || b.modelContext === null || b.modelRoom === null
    ? undefined
    : t("reading.roomTip", {
        context: tokenCount(b.modelContext),
        reply: tokenCount(b.reservedOut),
        rest: tokenCount(b.nonHistory),
        room: tokenCount(b.modelRoom),
      })

const LINE = "flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 text-caption text-ink-3 tabular-nums select-none"
const NUM = "text-ink-2"

const total = (c: InputComposition) => PARTS.reduce((s, [k]) => s + c[k], 0)

export const RequestReading = (props: { input: InputComposition; reported?: number; window?: WindowView }) => {
  return (
    <div class="flex flex-col gap-1" role="group" aria-label={t("reading.title")}>
      <div class={LINE}>
        <span class={NUM} data-tip={t("reading.estimatedTip")}>
          {t("reading.estimated", { tokens: tokenCount(total(props.input)) })}
        </span>
        <Show when={props.reported}>
          {(n) => (
            <span class={NUM} data-tip={t("reading.reportedTip")}>
              {t("reading.reported", { tokens: tokenCount(n()) })}
            </span>
          )}
        </Show>
        <For each={PARTS.filter(([k]) => props.input[k] > 0)} keyed={([k]) => k}>
          {(part) => (
            <span>
              {t(part()[1])} <span class={NUM}>{tokenCount(props.input[part()[0]])}</span>
            </span>
          )}
        </For>
      </div>
      <Show when={props.window?.cut && props.window}>
        {(w) => (
          <div class={LINE}>
            <Show when={w().budget.ceiling} fallback={<span>{t("reading.unbound")}</span>}>
              {(ceiling) => (
                <span data-tip={roomTip(w().budget)}>
                  {t("reading.ceiling", { tokens: tokenCount(ceiling()), by: binder(w().budget) })}
                </span>
              )}
            </Show>
            <Show when={w().cut!.outside}>{(n) => <span>{t("reading.outside", { n: n() })}</span>}</Show>
          </div>
        )}
      </Show>
    </div>
  )
}
