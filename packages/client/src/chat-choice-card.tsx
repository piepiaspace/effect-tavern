// A question of the assistant's to the player (#370, `ask_user`): one to four of them, each a few options and a line of
// the player's own, one at a time, over the composer for as long as the run waits. 1–9 picks, Enter goes on, with Shift a new line; what is
// written goes along with what is picked, or stands alone. Skip passes over the question it is on and keeps the others'
// answers. Nothing is chosen beforehand: a recommended option only says so.
// Two or more end on a review: every question with what goes out for it, read off the reply itself, each a way back to
// its question. From there on, going on from any question leads back to the review. Only the review sends, all in one
// reply; a lone question has nothing to sum up and is sent as it is answered.
// The card's keys work while the focus is in it, and a line being typed in the composer keeps the focus.
import type { ChoiceAnswer, ChoiceItem, ChoiceQuestion } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Button } from "@ui-sdk/solid/button"
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/solid/radio"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createEffect, createSignal, createUniqueId, For, onSettled, Show, untrack } from "solid-js"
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

/** What a reply says to one question: the labels picked, in the order picked, and the player's own words; nothing for a
 *  question it leaves out. */
export const saidTo = ({ id, options }: Pick<ChoiceItem, "id" | "options">, { answers }: ChoiceAnswer) => {
  if (!Object.hasOwn(answers, id)) return undefined
  const { selected, freeText } = answers[id]
  return {
    labels: selected.map((s) => options.find((o) => o.id === s)?.label ?? s).join(t("trace.sep")),
    own: freeText ?? "",
  }
}

export const ChatChoiceCard = (props: { ask: ChoiceAsk; under?: (el: HTMLElement) => () => void }) => {
  let card!: HTMLDivElement
  let pane!: HTMLDivElement
  let reviewTop = 0
  const items = () => props.ask.question.items
  /** The page: a question's place, or their count for the review. */
  const [at, setAt] = createSignal(0)
  const [furthest, setFurthest] = createSignal(0)
  const [picked, setPicked] = createSignal<Readonly<Record<string, Picked>>>({})
  const [sent, setSent] = createSignal(false)
  const lone = () => items().length === 1
  const reviewing = () => at() === items().length
  const item = () => items()[Math.min(at(), items().length - 1)]
  const mine = () => picked()[item().id] ?? NONE
  /** Where going on leads: the next page, or straight to the review once it has been seen. */
  const next = () => (furthest() === items().length ? furthest() : at() + 1)
  /** A question passed before may be passed again as it stands: emptied, it is skipped, and the review says so. */
  const passable = () => given(mine()) || at() < furthest()
  const reply = (): ChoiceAnswer => ({
    kind: "choice",
    answers: Object.fromEntries(
      items().flatMap(({ id }) => {
        const p = picked()[id]
        if (!p || !given(p)) return []
        const text = p.text.trim()
        return [[id, { selected: [...p.selected], ...(text && { freeText: text }) }]]
      }),
    ),
  })
  const tally = () => {
    const answered = Object.keys(reply().answers).length
    const skipped = items().length - answered
    if (!answered) return t("chat.choice.allSkipped")
    return [
      t("chat.choice.answered", { n: answered }),
      ...(skipped ? [t("chat.choice.skippedCount", { n: skipped })] : []),
    ].join(t("chat.sum.sep"))
  }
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
  /** To another page, the hand on the card: its keys answer that one too. Under a finger a line being written keeps the
   *  focus, and its keyboard, from question to question; to or from the review what had the focus is gone. */
  const go = (to: number) => {
    const review = items().length
    if (reviewing()) reviewTop = pane.scrollTop
    if (!untrack(coarse) || reviewing() || to === review) card.focus({ preventScroll: true })
    setAt(to)
    setFurthest((f) => Math.max(f, to))
  }
  createEffect(
    () => (reviewing() ? -1 : at()),
    (page) => {
      pane.scrollTop = page < 0 ? reviewTop : 0
    },
  )
  const send = (answers: ChoiceAnswer) => {
    if (sent()) return
    setSent(true)
    void answer(props.ask, answers).catch(() => {
      setSent(false)
      notify.error(t("chat.answerFailed"))
      // the key that sent it was disabled meanwhile, and let go of the focus
      if (document.activeElement === document.body) card.focus({ preventScroll: true })
    })
  }
  const on = () => {
    if (reviewing()) return send(reply())
    if (!passable()) return
    if (lone()) return send(reply())
    go(next())
  }
  const skip = () => {
    if (lone()) return send({ kind: "choice", answers: {} })
    change(item(), () => NONE)
    go(next())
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
      aria-label={reviewing() ? t("chat.choice.yours") : item().question}
      onKeyDown={(e) => {
        if (e.isComposing || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return
        const at = e.target as HTMLElement
        if (e.key === "Enter" && !e.shiftKey && !at.closest("button:not([role])")) {
          e.preventDefault()
          return on()
        }
        const option = !reviewing() && /^[1-9]$/.test(e.key) && !at.closest("textarea")
        const o = option && item().options[Number(e.key) - 1]
        if (!o) return
        e.preventDefault()
        pick(o.id)
      }}
    >
      <div ref={pane} class="ask scroller">
        <Show
          when={reviewing()}
          fallback={
            <div class="page">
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
          }
        >
          <div class="page">
            <p class="question">{t("chat.choice.yours")}</p>
            <ul class="summary">
              <For each={items()} keyed={(x) => x.id}>
                {(x, i) => (
                  <li>
                    <Said item={x()} reply={reply()} n={i() + 1} disabled={sent()} onOpen={() => go(i())} />
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
      </div>
      <Show when={!reviewing()}>
        <Textarea
          class="own"
          rows={1}
          aria-label={t("chat.choice.own")}
          placeholder={item().placeholder ?? t("chat.choice.own")}
          value={mine().text}
          disabled={sent()}
          onValueChange={(text) => change(item(), (p) => ({ ...p, text }))}
        />
      </Show>
      <div class="row">
        <Show when={!lone()}>
          <button
            type="button"
            class="icon sm"
            aria-label={t("chat.choice.prev")}
            disabled={at() === 0 || sent()}
            onClick={() => go(at() - 1)}
          >
            <Back />
          </button>
          <span class="count">{reviewing() ? tally() : `${at() + 1}/${items().length}`}</span>
        </Show>
        <span class="spacer" />
        <Show when={!reviewing()}>
          <Button class="btn sm ghost" disabled={sent()} onClick={skip}>
            {t("chat.choice.skip")}
          </Button>
        </Show>
        <Button class="btn sm primary" disabled={sent() || !(reviewing() || passable())} onClick={on}>
          {t(
            reviewing()
              ? "chat.choice.sendAll"
              : lone()
                ? "chat.choice.send"
                : next() === items().length
                  ? "chat.choice.review"
                  : "chat.choice.next",
          )}
        </Button>
      </div>
    </div>
  )
}

/** A question on the review over what goes out for it, a line each; the whole tile leads back to it, where both are
 *  read whole. */
const Said = (props: { item: ChoiceItem; reply: ChoiceAnswer; n: number; disabled: boolean; onOpen: () => void }) => {
  const words = createUniqueId()
  const said = () => {
    const x = saidTo(props.item, props.reply)
    return x && [x.labels, x.own].filter(Boolean).join(t("chat.sum.sep"))
  }
  return (
    <Button
      class="tile answer"
      aria-label={t("chat.choice.change", { n: props.n, question: props.item.question })}
      aria-describedby={words}
      disabled={props.disabled}
      onClick={() => props.onOpen()}
    >
      <span class="n" aria-hidden="true">
        {props.n}
      </span>
      <span class="asked">{props.item.question}</span>
      <span id={words} class="given" data-skipped={said() === undefined ? "" : undefined}>
        {said() ?? t("chat.choice.skipped")}
      </span>
    </Button>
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
