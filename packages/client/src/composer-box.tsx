// The composer's box, one for the story and the free chat: the strip naming the turn being revised (a tap scrolls to it,
// × or Escape cancels), the text, Send or Stop. What a surface adds hangs in the slots: `above` the text (the note, the
// format keys), `lead` before it (the snippets menu, the draft's mode), `tokens` in it, `keys` before Send.
import type { JSX } from "@solidjs/web"
import { onSettled, Show, untrack } from "solid-js"
import { autosize } from "./autosize.ts"
import { Close, Edit, Send, Stop } from "./icons.tsx"
import { imeController } from "./ime.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

/** The turn whose line is in the box: its name, the way to it, and the way out. */
export interface Revising {
  readonly turn: string
  readonly locate: () => void
  readonly cancel: () => void
}
/** A tap on a control must not take focus (and the phone's keyboard) from the box. */
export const keepFocus = (e: Event) => e.preventDefault()

export const ComposerBox = (props: {
  class?: string
  text: string
  onText: (text: string) => void
  label: string
  placeholder: string
  /** What is in the box may be sent now. */
  ready: boolean
  /** A run is going on: Stop stands where Send was. */
  busy: boolean
  /** Sends; false when nothing went. */
  submit: () => boolean
  stop: () => void
  revising?: Revising
  above?: JSX.Element
  lead?: JSX.Element
  tokens?: JSX.Element
  keys?: JSX.Element
  boxRef?: (el: HTMLTextAreaElement) => void
  /** A key the surface takes for itself: true when it did. */
  onKey?: (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }, composing: boolean) => boolean
}) => {
  let box: HTMLTextAreaElement | undefined
  const ime = imeController(() => untrack(() => props.submit()))
  onSettled(() => ime.dispose)
  return (
    <form
      class={["composer", props.class]}
      onSubmit={(e) => {
        e.preventDefault()
        props.submit()
      }}
    >
      <div
        class="box"
        // The whole box is the input: a press on its padding, an attachment's strip or the keys row lands in the
        // text, never blurs it.
        onPointerDown={(e) => {
          const at = e.target as HTMLElement
          if (at.closest("button, textarea, [popover]")) return
          e.preventDefault()
          ;(at.closest(".attach.note")?.querySelector("textarea") ?? box)?.focus()
        }}
      >
        <Show when={props.revising}>
          {(r) => (
            <div class="attach revise">
              <button
                type="button"
                class="bare"
                aria-label={t("composer.showTurn")}
                onPointerDown={keepFocus}
                onClick={() => r().locate()}
              >
                <Edit aria-hidden="true" />
                {t("composer.revising", { turn: r().turn })}
              </button>
              <span class="spacer" />
              <button
                type="button"
                class="icon"
                aria-label={t("common.cancel")}
                onPointerDown={keepFocus}
                onClick={() => r().cancel()}
              >
                <Close />
              </button>
            </div>
          )}
        </Show>
        {props.above}
        <div class="row">
          {props.lead}
          <div class="compose-input">
            {props.tokens}
            <textarea
              ref={[
                (el) => {
                  box = el
                  props.boxRef?.(el)
                },
                autosize(() => props.text),
              ]}
              value={props.text}
              placeholder={props.placeholder}
              aria-label={props.label}
              enterkeyhint="enter"
              onInput={(e) => props.onText(e.currentTarget.value)}
              onCompositionStart={ime.compositionStart}
              onCompositionEnd={ime.compositionEnd}
              onKeyDown={(e) => {
                const composing = e.isComposing || ime.compositionActive()
                if (props.onKey?.(e, composing)) return
                if (e.key === "Escape" && !composing && props.revising) props.revising.cancel()
                else ime.keyDown(e)
              }}
            />
          </div>
          {props.keys}
          <Show
            when={props.busy}
            fallback={
              <Tip
                label={t("composer.send")}
                shortcut="mod+enter"
                type="submit"
                class="send"
                disabled={!props.ready}
                onPointerDown={keepFocus}
              >
                <Send />
              </Tip>
            }
          >
            <Tip label={t("composer.stop")} class="send" onPointerDown={keepFocus} onClick={() => props.stop()}>
              <Stop />
            </Tip>
          </Show>
        </div>
      </div>
    </form>
  )
}
