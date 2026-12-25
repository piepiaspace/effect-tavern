// Agent beside the card in the workshop (#370): the tab's conversation (tab-state.ts `conversationOf`), the same reader
// the chat space draws (chat-reader.tsx) and never a second one, so its run, its place and its opened steps go with it.
// On a wide screen it is an independent floating card next to the workshop card with a draggable seam; under 72rem a
// drawer over the card, closed until its key is pressed.
import type { PromptRef } from "@effect-tavern/runtime/src/prompt-input.ts"
import { bindDrag, bindLayer, definePrimitive, dragThreshold } from "@ui-sdk/core"
import { Button } from "@ui-sdk/solid/button"
import { createParts } from "@ui-sdk/solid/primitive"
import { createEffect, createSignal, Show } from "solid-js"
import { agentHere, focusComposer, talkBeside } from "./chat-pages.ts"
import { t } from "./i18n.ts"
import { Bot, Close } from "./icons.tsx"
import { page } from "./tab-state.ts"
import { wide } from "./viewport.ts"

const KEY = '[aria-controls="chat-page"]'
const WIDTH_KEY = "companion-w"
const STEP = 16
const COMPANION = { default: 384, min: 320, max: 576 } as const

const clampWidth = (n: number, maxCap: number = COMPANION.max): number => {
  const hi = Math.max(COMPANION.min, Math.min(COMPANION.max, Math.floor(maxCap)))
  return Math.round(Math.min(hi, Math.max(COMPANION.min, n)))
}

const storedWidth = (): number => {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(raw) && raw >= COMPANION.min && raw <= COMPANION.max ? Math.round(raw) : COMPANION.default
  } catch {
    return COMPANION.default
  }
}

const saveWidth = (n: number): void => {
  try {
    localStorage.setItem(WIDTH_KEY, String(n))
  } catch {
    // storage unavailable
  }
}

/** Opened or closed by the player, on a screen as wide as it was then. Untouched, a column shows and a drawer waits. */
const [asked, setAsked] = createSignal<{ open: boolean; wide: boolean }>()
const [width, setWidth] = createSignal(storedWidth())
const [dragging, setDragging] = createSignal(false)

export const companionWidth = (): number => width()
export const companionResizing = (): boolean => dragging()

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

type CompanionEdgeOptions = {
  width: number
  onWidth: (w: number) => void
  onDragging: (active: boolean) => void
}

const companionEdge = definePrimitive({
  name: "companion-edge",
  options: { width: "number", onWidth: "callback", onDragging: "callback" },
  state: (o: CompanionEdgeOptions) => ({ width: o.width }),
  sync: (o: CompanionEdgeOptions) => ({ width: o.width }),
  api: (context) => {
    let stop: (() => void) | undefined
    context.onDestroy(() => stop?.())
    return {
      setWidth(w: number) {
        const next = clampWidth(w)
        context.options().onWidth(next)
        saveWidth(next)
      },
      pointerdown(event: PointerEvent, el: HTMLElement) {
        if (event.button !== 0) return
        event.preventDefault()
        stop?.()
        const stage = el.closest<HTMLElement>(".stage-card")
        const rect = stage?.getBoundingClientRect()
        const startWidth = context.options().width
        const cap = rect ? rect.width * 0.52 : COMPANION.max
        let latest = startWidth
        context.options().onDragging(true)
        stop = bindDrag(el, event, {
          threshold: dragThreshold,
          cancelOnEscape: true,
          onMove: (at) => {
            const right = rect ? rect.right : window.innerWidth
            latest = clampWidth(right - at.x, cap)
            context.options().onWidth(latest)
          },
          onEnd: (_end, canceled) => {
            stop = undefined
            context.options().onDragging(false)
            if (canceled) {
              context.options().onWidth(startWidth)
              return
            }
            saveWidth(latest)
          },
        })
      },
      keydown(event: KeyboardEvent) {
        const cur = context.options().width
        const next = {
          ArrowLeft: cur + STEP,
          ArrowRight: cur - STEP,
          Home: COMPANION.min,
          End: COMPANION.max,
        }[event.key]
        if (next === undefined) return
        event.preventDefault()
        const clamped = clampWidth(next)
        context.options().onWidth(clamped)
        saveWidth(clamped)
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
        "aria-valuemin": String(COMPANION.min),
        "aria-valuemax": String(COMPANION.max),
      }),
      on: {
        pointerdown: (event, { el, api }) => api.pointerdown(event, el!),
        keydown: (event, { api }) => api.keydown(event),
      },
    }),
  }),
  agent: { actions: ["setWidth"] },
})

const CompanionEdge = createParts(companionEdge, { root: "div" }).Root

export const CompanionResizer = () => (
  <Show when={chatPlace() === "column" && companionOpen()}>
    <CompanionEdge
      class="companion-resizer"
      aria-label={t("workshop.resizeCompanion")}
      width={width()}
      onWidth={setWidth}
      onDragging={setDragging}
    />
  </Show>
)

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

/** The workshop's key for it. Opening attaches the active card as a structured `@` ref chip, leaving the input empty. */
export const CompanionKey = (props: { card: () => PromptRef }) => (
  <Button
    class={{ icon: true, sm: true, "companion-key": true }}
    aria-label={t("chat.mode.agent")}
    data-tip={t("chat.mode.agent")}
    aria-controls="chat-page"
    aria-expanded={companionOpen() ? "true" : "false"}
    data-pressed={companionOpen() ? "" : undefined}
    onClick={() => {
      if (companionOpen()) return closeCompanion()
      talkBeside({ ref: props.card() })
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
