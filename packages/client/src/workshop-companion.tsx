// Agent beside the card in the workshop (#370): the tab's conversation (tab-state.ts `conversationOf`), the same reader
// the chat space draws (chat-reader.tsx) and never a second one, so its run, its place and its opened steps go with it.
// On a wide screen the two are cards side by side, the seam between them dragged to size; under 72rem it is a drawer over
// the card, closed until its key is pressed.
import type { PromptRef } from "@effect-tavern/runtime/src/prompt-input.ts"
import { bindDrag, bindLayer, definePrimitive, dragThreshold } from "@ui-sdk/core"
import { Button } from "@ui-sdk/solid/button"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createParts } from "@ui-sdk/solid/primitive"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import { expandBeside, followCard, newBeside, opening, showBeside, talkBeside } from "./chat-box.ts"
import { focusComposer, talkHere } from "./chat-pages.ts"
import { held } from "./chat-state.ts"
import { ChatList } from "./chat-workspace.tsx"
import { t } from "./i18n.ts"
import { Bot, Close, Expand, History } from "./icons.tsx"
import { leaveWithGuard } from "./pages.ts"
import { activeOf, conversationOf, page, tabs } from "./tab-state.ts"
import { Tip } from "./tooltip.tsx"
import { wide } from "./viewport.ts"
import { closable } from "./back.ts"

const KEY = '[aria-controls="chat-page"]'

/** Opened or closed by the player, on a screen as wide as it was then. Untouched, a column shows and a drawer waits. */
const [asked, setAsked] = createSignal<{ open: boolean; wide: boolean }>()

/** Where the conversation is drawn. */
export const chatPlace = (): "stage" | "column" | "drawer" =>
  page() !== "manuscript" ? "stage" : wide() ? "column" : "drawer"
export const companionOpen = (): boolean => {
  if (page() !== "manuscript" || !talkHere()) return false
  const own = asked()
  return own?.wide === wide() ? own.open : wide()
}
const closeCompanion = () => setAsked({ open: false, wide: wide() })
const openCompanion = (): void => {
  setAsked({ open: true, wide: wide() })
  // under 72rem the drawer takes the focus itself, so no keyboard rises over what just opened
  if (wide()) requestAnimationFrame(focusComposer)
}

// ───────── The column's width ─────────
const WIDTH = "companion-w"
const BAND = { default: 384, min: 320, max: 576 } as const
const inBand = (width: number): number => Math.round(Math.min(BAND.max, Math.max(BAND.min, width)))
const remembered = (): number => {
  try {
    return inBand(Number(localStorage.getItem(WIDTH)) || BAND.default)
  } catch {
    return BAND.default
  }
}
const [width, setWidth] = createSignal(remembered())
/** What the player set; the stage keeps the card at about half of itself whatever that is (shell.tsx). */
export const companionWidth = width
const keepWidth = (to: number): void => {
  setWidth(to)
  try {
    localStorage.setItem(WIDTH, String(to))
  } catch {
    // a browser without storage keeps the width for the page's life
  }
}

type SeamOptions = {
  width: number
  /** The width under the hand. */
  onTrack?: (width: number) => void
  /** The width to remember: the hand let go, a key, an agent. */
  onWidth?: (width: number) => void
}
const seam = definePrimitive({
  name: "companion-seam",
  options: { width: "number", onTrack: "callback", onWidth: "callback" },
  state: (o: SeamOptions) => ({ width: o.width }),
  sync: (o: SeamOptions) => ({ width: o.width }),
  api: (context) => {
    let stop: (() => void) | undefined
    context.onDestroy(() => stop?.())
    const to = (width: number) => context.options().onWidth?.(inBand(width))
    return {
      setWidth: to,
      pointerdown(event: PointerEvent, el: HTMLElement) {
        if (event.button !== 0) return
        event.preventDefault()
        stop?.()
        const from = context.options().width
        const right = el.parentElement!.getBoundingClientRect().right
        let at = from
        stop = bindDrag(el, event, {
          threshold: dragThreshold,
          cancelOnEscape: true,
          onMove: ({ x }) => context.options().onTrack?.((at = inBand(right - x))),
          onEnd: (_, canceled) => {
            stop = undefined
            to(canceled ? from : at)
          },
        })
      },
      keydown(event: KeyboardEvent) {
        const { width } = context.options()
        const next = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: BAND.min, End: BAND.max }[event.key]
        if (next === undefined) return
        event.preventDefault()
        to(next)
      },
    }
  },
  slots: (slot) => ({
    root: slot({
      role: "separator",
      focus: "tab-stop",
      keys: ["ArrowLeft", "ArrowRight", "Home", "End"],
      attrs: (state) => ({
        tabindex: "0",
        "aria-orientation": "vertical",
        "aria-valuenow": String(state.width),
        "aria-valuemin": String(BAND.min),
        "aria-valuemax": String(BAND.max),
      }),
      on: {
        pointerdown: (event, { el, api }) => api.pointerdown(event, el!),
        keydown: (event, { api }) => api.keydown(event),
      },
    }),
  }),
  agent: { actions: ["setWidth"] },
})
const Seam = createParts(seam, { root: "div" }).Root

export const CompanionResizer = () => (
  <Show when={chatPlace() === "column" && companionOpen()}>
    <Seam
      class="companion-resizer"
      aria-label={t("workshop.resizeCompanion")}
      width={width()}
      onTrack={setWidth}
      onWidth={keepWidth}
    />
  </Show>
)

/** The page as a layer of its own while it is a drawer: Escape, or a press beside it, closes it (its key does so
 *  itself), the focus goes in as it opens and back to the key as it closes. */
export const companionLayer = (panel: () => HTMLElement | undefined): void => {
  const offBack = closable({
    steps: () => (chatPlace() === "drawer" && companionOpen() ? 1 : 0),
    close: closeCompanion,
  })
  onCleanup(offBack)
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

/** The workshop's one key for it. Opened, the talk has the card named in its box and no words of ours; another card on
 *  the stage takes its place. Closed, it says how many conditions wait to be wired. */
export const CompanionKey = (props: { card: PromptRef; waiting?: number }) => {
  const waiting = () => (companionOpen() ? 0 : (props.waiting ?? 0))
  const name = () =>
    [t("chat.mode.agent"), ...(waiting() ? [t("prompts.waitingCount", { n: waiting() })] : [])].join(" · ")
  /** The conversation beside the card, once what was said in it is here to tell which cards it spoke of. */
  const talk = () => {
    const on = conversationOf(activeOf(tabs()))
    return on === "draft" || held()?.id === on ? on : null
  }
  // the same card under another title is no other card
  const about = createMemo(
    () => {
      const on = companionOpen() ? talk() : null
      return on === null ? null : { card: props.card, on }
    },
    { equals: (a, b) => a?.card.id === b?.card.id && a?.on === b?.on },
  )
  createEffect(about, (now) => {
    if (now) queueMicrotask(() => followCard(now.card)) // it writes the box and reads it back: after the flush it runs in
  })
  return (
    <Button
      class="icon sm companion-key"
      aria-label={name()}
      data-tip={name()}
      data-waiting={waiting() ? "true" : undefined}
      aria-controls="chat-page"
      aria-expanded={companionOpen() ? "true" : "false"}
      onClick={() => {
        if (companionOpen()) return closeCompanion()
        talkBeside({ card: props.card })
        openCompanion()
      }}
    >
      <Bot aria-hidden="true" />
    </Button>
  )
}

/** The other conversations, one of them picked or a new one begun without leaving the card. */
const CompanionChats = () => {
  const strip = read(tabs)
  const [open, setOpen] = createSignal(false)
  return (
    <Popover presentation="auto" open={open()} onOpenChange={setOpen}>
      <PopoverTrigger class="icon sm" aria-label={t("workshop.companionChats")} data-tip={t("workshop.companionChats")}>
        <History aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        class="companion-chats"
        aria-label={t("workshop.companionChats")}
        side="bottom"
        align="end"
        sideOffset={8}
        alignOffset={-56}
        collisionPadding={12}
      >
        <ChatList
          on={conversationOf(activeOf(strip()))}
          shown
          compact
          onPick={(id) => {
            setOpen(false)
            showBeside(id)
          }}
          onNew={() => {
            setOpen(false)
            newBeside()
            if (wide()) requestAnimationFrame(focusComposer)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/** Its keys while it stands beside the card: the other conversations, the whole stage, away. */
export const CompanionKeys = () => {
  const sending = read(opening)
  return (
    <Show when={chatPlace() !== "stage"}>
      <CompanionChats />
      <Tip
        label={t("workshop.expandCompanion")}
        class="icon sm"
        disabled={sending()}
        onClick={() => leaveWithGuard(() => void expandBeside())}
      >
        <Expand aria-hidden="true" />
      </Tip>
      <button type="button" class="icon sm" aria-label={t("common.close")} onClick={closeCompanion}>
        <Close />
      </button>
    </Show>
  )
}
