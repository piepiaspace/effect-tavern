import { type JSX } from "@solidjs/web"
import { Show, createSignal, onSettled, omit } from "solid-js"

const TIP_ID = "app-tooltip"
const OPEN_DELAY_MS = 500
const WARM_WINDOW_MS = 400
const OFFSET_PX = 6
const VIEWPORT_PAD_PX = 8

const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

const formatKey = (raw: string): string =>
  raw
    .split("+")
    .map((part) => {
      const k = part.toLowerCase()
      if (k === "mod") return APPLE ? "⌘" : "Ctrl"
      if (k === "shift") return APPLE ? "⇧" : "Shift"
      if (k === "alt") return APPLE ? "⌥" : "Alt"
      if (k === "enter") return "↵"
      if (k === "esc" || k === "escape") return "Esc"
      return part.length === 1 ? part.toUpperCase() : part
    })
    .join(APPLE ? "" : "+")

interface ActiveTip {
  label: string
  shortcut?: string
  instant: boolean
}

export const AppTooltip = () => {
  const [state, setState] = createSignal<ActiveTip | null>(null)
  let el: HTMLDivElement | undefined

  onSettled(() => {
    if (el && "popover" in el) el.popover = "manual"
    let active: HTMLElement | null = null
    let pending: HTMLElement | null = null
    let suppressed: HTMLElement | null = null
    let describedByUs: HTMLElement | null = null
    let openTimer: ReturnType<typeof setTimeout> | undefined
    let placeFrame: number | undefined
    let pointerModality = false
    let closedAt = 0

    const clearDescribe = () => {
      if (describedByUs?.getAttribute("aria-describedby") === TIP_ID) {
        describedByUs.removeAttribute("aria-describedby")
      }
      describedByUs = null
    }

    const place = (trigger: HTMLElement) => {
      const tip = el
      if (!tip) return
      try {
        if (!tip.matches(":popover-open")) tip.showPopover()
      } catch {
        // Fallback when Popover API is unavailable
      }
      const r = trigger.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) {
        hide(false)
        return
      }
      const t = tip.getBoundingClientRect()
      let top = r.top - t.height - OFFSET_PX
      let side: "top" | "bottom" = "top"
      if (top < VIEWPORT_PAD_PX) {
        top = r.bottom + OFFSET_PX
        side = "bottom"
      }
      const maxLeft = Math.max(VIEWPORT_PAD_PX, window.innerWidth - t.width - VIEWPORT_PAD_PX)
      const left = Math.min(maxLeft, Math.max(VIEWPORT_PAD_PX, r.left + (r.width - t.width) / 2))
      tip.dataset["side"] = side
      tip.style.left = `${Math.round(left)}px`
      tip.style.top = `${Math.round(top)}px`
    }

    const hide = (recordWarm = true) => {
      clearTimeout(openTimer)
      openTimer = undefined
      if (placeFrame !== undefined) {
        cancelAnimationFrame(placeFrame)
        placeFrame = undefined
      }
      pending = null
      if (!active) return
      active = null
      clearDescribe()
      if (recordWarm) closedAt = Date.now()
      setState(null)
      try {
        if (el?.matches(":popover-open")) el.hidePopover()
      } catch {}
    }

    const show = (trigger: HTMLElement, instant: boolean) => {
      const label = (trigger.dataset["tip"] || trigger.getAttribute("aria-label"))?.trim()
      if (!label) {
        hide(false)
        return
      }
      clearTimeout(openTimer)
      openTimer = undefined
      pending = null
      if (active !== trigger) clearDescribe()
      active = trigger
      if (!trigger.hasAttribute("aria-describedby")) {
        trigger.setAttribute("aria-describedby", TIP_ID)
        describedByUs = trigger
      }
      setState({ label, shortcut: trigger.dataset["tipKey"] || undefined, instant })
      queueMicrotask(() => {
        if (active === trigger) place(trigger)
      })
    }

    const findTip = (node: EventTarget | null): HTMLElement | null =>
      node instanceof Element ? node.closest<HTMLElement>("[data-tip]") : null

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return
      const target = findTip(e.target)
      if (!target || target === suppressed || target === active || target.matches(":disabled")) return
      if (active || Date.now() - closedAt < WARM_WINDOW_MS) {
        show(target, true)
        return
      }
      clearTimeout(openTimer)
      pending = target
      openTimer = setTimeout(() => {
        if (pending === target && target.isConnected) show(target, false)
      }, OPEN_DELAY_MS)
    }

    const onPointerOut = (e: PointerEvent) => {
      if (!active && !pending && !suppressed) return
      const from = findTip(e.target)
      const to = findTip(e.relatedTarget)
      if (from && from === to) return
      if (suppressed && to !== suppressed) suppressed = null
      if (pending && from === pending) {
        clearTimeout(openTimer)
        openTimer = undefined
        pending = null
      }
      if (active && from === active) hide(true)
    }

    const onPointerDown = (e: PointerEvent) => {
      pointerModality = true
      const target = findTip(e.target)
      if (target) suppressed = target
      if (active || pending) hide(false)
    }

    const onFocusIn = (e: FocusEvent) => {
      if (pointerModality) return
      const target = findTip(e.target)
      if (!target || target.matches(":disabled") || !target.matches(":focus-visible")) return
      show(target, Boolean(active))
    }

    const onFocusOut = (e: FocusEvent) => {
      const from = findTip(e.target)
      if (active && from === active) hide(false)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) pointerModality = false
      if (e.key === "Escape" && active) {
        e.stopPropagation()
        hide(false)
      }
    }

    const onTransitionEnd = (e: TransitionEvent) => {
      if (active && e.target instanceof Element && e.target.contains(active)) onScrollOrResize()
    }

    const onScrollOrResize = () => {
      if (!active) return
      if (!active.isConnected) {
        hide(false)
        return
      }
      if (placeFrame !== undefined) return
      placeFrame = requestAnimationFrame(() => {
        placeFrame = undefined
        if (active?.isConnected) place(active)
      })
    }

    document.addEventListener("pointerover", onPointerOver, true)
    document.addEventListener("pointerout", onPointerOut, true)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("focusin", onFocusIn, true)
    document.addEventListener("focusout", onFocusOut, true)
    document.addEventListener("keydown", onKeyDown, true)
    document.addEventListener("transitionend", onTransitionEnd, true)
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true })
    window.addEventListener("resize", onScrollOrResize, { passive: true })

    return () => {
      clearTimeout(openTimer)
      if (placeFrame !== undefined) cancelAnimationFrame(placeFrame)
      clearDescribe()
      document.removeEventListener("pointerover", onPointerOver, true)
      document.removeEventListener("pointerout", onPointerOut, true)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("focusin", onFocusIn, true)
      document.removeEventListener("focusout", onFocusOut, true)
      document.removeEventListener("keydown", onKeyDown, true)
      document.removeEventListener("transitionend", onTransitionEnd, true)
      window.removeEventListener("scroll", onScrollOrResize, true)
      window.removeEventListener("resize", onScrollOrResize)
    }
  })

  return (
    <div
      id={TIP_ID}
      ref={(node) => (el = node)}
      role="tooltip"
      class="app-tooltip"
      data-open={state() ? "" : undefined}
      data-instant={state()?.instant ? "" : undefined}
    >
      <Show when={state()}>
        {(s) => (
          <>
            <span class="app-tooltip-label">{s().label}</span>
            <Show when={s().shortcut}>{(k) => <kbd class="app-tooltip-key">{formatKey(k())}</kbd>}</Show>
          </>
        )}
      </Show>
    </div>
  )
}

type TipProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  shortcut?: string
}

export const Tip = (props: TipProps): JSX.Element => {
  const rest = omit(props, "label", "shortcut", "type")
  return (
    <button
      type={props.type ?? "button"}
      data-tip={props.label}
      data-tip-key={props.shortcut}
      aria-label={props["aria-label"] ?? props.label}
      {...rest}
    />
  )
}
