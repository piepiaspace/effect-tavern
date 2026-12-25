// Agent beside the card in the workshop (#370): the tab's conversation (tab-state.ts `conversationOf`), the same reader
// the chat space draws (chat-reader.tsx) and never a second one, so its run, its place and its opened steps go with it.
// On a wide screen it is a column of the stage next to the card, which is laid out in what is left; under 72rem a
// drawer over the card, closed until its key is pressed. The card keeps the stage: nothing here splits it further.
import { bindLayer } from "@ui-sdk/core"
import { Button } from "@ui-sdk/solid/button"
import { createEffect, createSignal, Show } from "solid-js"
import { agentHere, focusComposer, talkBeside } from "./chat-pages.ts"
import { t } from "./i18n.ts"
import { Bot, Close } from "./icons.tsx"
import { page } from "./tab-state.ts"
import { wide } from "./viewport.ts"

const KEY = '[aria-controls="chat-page"]'
/** Opened or closed by the player, on a screen as wide as it was then. Untouched, a column shows and a drawer waits. */
const [asked, setAsked] = createSignal<{ open: boolean; wide: boolean }>()

/** Where the conversation is drawn. */
export const chatPlace = (): "stage" | "column" | "drawer" =>
  page() !== "manuscript" ? "stage" : wide() ? "column" : "drawer"
export const companionOpen = (): boolean => {
  if (page() !== "manuscript" || !agentHere()) return false
  const own = asked()
  return own?.wide === wide() ? own.open : wide()
}
const closeCompanion = () => setAsked({ open: false, wide: wide() })
export const openCompanion = (): void => {
  setAsked({ open: true, wide: wide() })
  // under 72rem the drawer takes the focus itself, so no keyboard rises over what just opened
  if (wide()) requestAnimationFrame(focusComposer)
}

/** The page as a layer of its own while it is a drawer: Escape, or a press beside it, closes it (its key does so
 *  itself), the focus goes in as it opens and back to the key as it closes. */
export const companionLayer = (panel: () => HTMLElement | undefined): void => {
  createEffect(
    () => companionOpen() && !wide(),
    (drawn) => {
      const el = panel()
      if (!drawn || !el) return
      el.focus({ preventScroll: true })
      const unbind = bindLayer(el, {
        contains: (target) => target instanceof Element && target.closest(KEY) !== null,
        onDismiss: closeCompanion,
      })
      return () => {
        unbind()
        requestAnimationFrame(() => {
          const on = document.activeElement
          if (el.inert && (on === document.body || el.contains(on)))
            document.querySelector<HTMLElement>(KEY)?.focus({ preventScroll: true })
        })
      }
    },
  )
  // left by any way, a drawer is closed when the workshop is next entered
  createEffect(
    () => page() !== "manuscript",
    (left) => {
      if (left) setAsked((own) => (own?.wide === false ? undefined : own))
    },
  )
}

/** The workshop's key for it. With no conversation beside the card yet, `line` starts one: what card this is. */
export const CompanionKey = (props: { line: () => string }) => (
  <Button
    class="icon sm"
    aria-label={t("chat.mode.agent")}
    data-tip={t("chat.mode.agent")}
    aria-controls="chat-page"
    aria-expanded={companionOpen() ? "true" : "false"}
    onClick={() => {
      if (companionOpen()) return closeCompanion()
      if (!agentHere()) talkBeside(props.line())
      openCompanion()
    }}
  >
    <Bot aria-hidden="true" />
  </Button>
)

export const CompanionClose = () => (
  <Show when={chatPlace() !== "stage"}>
    <button type="button" class="icon sm" aria-label={t("common.close")} onClick={closeCompanion}>
      <Close />
    </button>
  </Show>
)
