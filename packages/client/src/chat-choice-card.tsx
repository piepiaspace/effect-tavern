// A question of the assistant's to the player (#370, `ask_user`): one to four of them, each a few options and a line of
// the player's own, one at a time, over the composer for as long as the run waits. 1–9 picks, Enter goes on and sends
// the last; what is written goes along with what is picked, or stands alone. Nothing is chosen beforehand: a
// recommended option only says so. Its own keys work while the focus is in it, and a line being typed in the composer
// keeps the focus.
import type { ChoiceAnswer, ChoiceItem, ChoiceQuestion } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/solid/radio"
import { createSignal, For, onSettled, Show, untrack } from "solid-js"
import { answer, type Ask } from "./chat-state.ts"
import { Tick } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Back } from "./icons.tsx"
import { notify } from "./toast.ts"
import { coarse } from "./viewport.ts"

type ChoiceAsk = Ask & { readonly question: ChoiceQuestion }
export const isChoice = (a: Ask): a is ChoiceAsk => a.question.kind === "choice"

type Picked = { readonly selected: readonly string[]; readonly text: string }
const NONE: Picked = { selected: [], text: "" }
const given = (p: Picked) => p.selected.length > 0 || p.text.trim() !== ""

export const ChatChoiceCard = (props: { ask: ChoiceAsk; under?: (el: HTMLElement) => () => void }) => {
  let card!: HTMLDivElement
  const items = () => props.ask.question.items
  const [at, setAt] = createSignal(0)
  const [picked, setPicked] = createSignal<Readonly<Record<string, Picked>>>({})
  const [sent, setSent] = createSignal(false)
  const item = () => items()[at()]
  const mine = () => picked()[item().id] ?? NONE
  const last = () => at() === items().length - 1
  const change = (of: ChoiceItem, f: (p: Picked) => Picked) =>
    setPicked((all) => ({ ...all, [of.id]: f(all[of.id] ?? NONE) }))
  const pick = (id: string) => {
    if (sent()) return
    const of = item()
    change(of, (p) => {
      const on = p.selected.includes(id)
      if (of.multiSelect) return { ...p, selected: on ? p.selected.filter((x) => x !== id) : [...p.selected, id] }
      return { ...p, selected: on ? [] : [id] }
    })
  }
  /** To another question, the hand on the card: its keys answer that one too. */
  const go = (to: number) => {
    setAt(to)
    if (!untrack(coarse)) card.focus({ preventScroll: true })
  }
  const send = (reply: ChoiceAnswer) => {
    if (sent()) return
    setSent(true)
    void answer(props.ask, reply).catch(() => {
      setSent(false)
      notify.error(t("chat.answerFailed"))
    })
  }
  const on = () => {
    if (!given(mine())) return
    if (!last()) return go(at() + 1)
    // an earlier one gone back to and emptied is asked again
    const open = items().findIndex((x) => !given(picked()[x.id] ?? NONE))
    if (open >= 0) return go(open)
    send({
      kind: "choice",
      answers: Object.fromEntries(
        items().map(({ id }) => {
          const { selected, text } = picked()[id]
          return [id, { selected: [...selected], ...(text.trim() && { freeText: text.trim() }) }]
        }),
      ),
    })
  }
  onSettled(() => {
    const field = document.activeElement
    const typing = field instanceof HTMLTextAreaElement && field.value !== ""
    if (!untrack(coarse) && !typing && (field === document.body || field?.closest(".chat-main")))
      card.focus({ preventScroll: true })
    return props.under?.(card)
  })
  return (
    <div
      ref={card}
      class="chat-choice"
      role="group"
      tabindex={-1}
      aria-label={item().question}
      onKeyDown={(e) => {
        if (e.isComposing || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return
        const at = e.target as HTMLElement
        if (e.key === "Enter" && !at.closest("button:not([role])")) {
          e.preventDefault()
          return on()
        }
        const option = /^[1-9]$/.test(e.key) && !at.closest("input:not([type=radio], [type=checkbox])")
        const o = option && item().options[Number(e.key) - 1]
        if (!o) return
        e.preventDefault()
        pick(o.id)
      }}
    >
      <div class="ask scroller">
        <p class="question" data-selectable>
          {item().question}
        </p>
        <Show
          when={item().multiSelect}
          fallback={
            <RadioGroup
              class="answers"
              aria-label={item().question}
              value={mine().selected[0] ?? null}
              disabled={sent()}
              onValueChange={(id) => {
                if (id !== null && !mine().selected.includes(id)) pick(id)
              }}
            >
              <For each={item().options} keyed={(o) => o.id}>
                {(o, i) => (
                  <label class="option">
                    <Radio class="radio" value={o().id}>
                      <RadioIndicator class="mark" />
                    </Radio>
                    <Words option={o()} n={i() + 1} />
                  </label>
                )}
              </For>
            </RadioGroup>
          }
        >
          <div class="answers">
            <For each={item().options} keyed={(o) => o.id}>
              {(o, i) => (
                <Tick
                  class="option"
                  on={mine().selected.includes(o().id)}
                  disabled={sent()}
                  onFlip={() => pick(o().id)}
                >
                  <Words option={o()} n={i() + 1} />
                </Tick>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Input
        class="own"
        aria-label={t("chat.choice.own")}
        placeholder={item().placeholder ?? t("chat.choice.own")}
        value={mine().text}
        disabled={sent()}
        onValueChange={(text) => change(item(), (p) => ({ ...p, text }))}
      />
      <div class="row">
        <Show when={items().length > 1}>
          <button
            type="button"
            class="icon sm"
            aria-label={t("chat.choice.prev")}
            disabled={at() === 0 || sent()}
            onClick={() => go(at() - 1)}
          >
            <Back />
          </button>
          <span class="count">
            {at() + 1}/{items().length}
          </span>
        </Show>
        <span class="spacer" />
        <Button
          class="btn sm ghost"
          disabled={sent()}
          onClick={() => send({ kind: "choice", dismissed: true, answers: {} })}
        >
          {t("chat.choice.skip")}
        </Button>
        <Button class="btn sm primary" disabled={sent() || !given(mine())} onClick={on}>
          {t(last() ? "chat.choice.send" : "chat.choice.next")}
        </Button>
      </div>
    </div>
  )
}

const Words = (props: { option: ChoiceItem["options"][number]; n: number }) => (
  <>
    <span class="words">
      <span class="label">
        {props.option.label}
        <Show when={props.option.recommended}>
          <span class="tag">{t("chat.choice.recommended")}</span>
        </Show>
      </span>
      <Show when={props.option.description}>{(text) => <span class="about">{text()}</span>}</Show>
    </span>
    <Show when={props.n <= 9 && !coarse()}>
      <kbd aria-hidden="true">{props.n}</kbd>
    </Show>
  </>
)
