import { type JSX } from "@solidjs/web"
import { ariaKeyshortcuts, formatShortcut } from "@ui-sdk/solid/shortcuts"
import { Show, createSignal, onSettled, omit } from "solid-js"

const TIP_ID = "app-tooltip"
const OPEN_DELAY_MS = 500
const WARM_WINDOW_MS = 400
const EXIT_FALLBACK_MS = 200
const OFFSET_PX = 6
const VIEWPORT_PAD_PX = 8

const normalize = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim()

const accessibleName = (el: HTMLElement): string => {
  const labelledBy = el.getAttribute("aria-labelledby")
  if (labelledBy) {
    const parts = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => normalize(document.getElementById(id)?.textContent))
      .filter(Boolean)
    if (parts.length > 0) return parts.join(" ")
  }
  const ariaLabel = normalize(el.getAttribute("aria-label"))
  if (ariaLabel) return ariaLabel
  return normalize(el.textContent)
}

/** Whether `el` draws an ellipsis now: it asks for one and its text is wider than it is. */
const drawsCut = (el: HTMLElement): boolean =>
  el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis"
const isCut = (el: Element): el is HTMLElement => el instanceof HTMLElement && drawsCut(el)
/** The text `el` cuts, read whole: a KeepTail's start and end are one name. */
const wholeOf = (el: HTMLElement): HTMLElement => el.closest<HTMLElement>(".keep-tail") ?? el
const CUT_CLIMB = 4
/** The cut text under the pointer, from the node up a few parents. */
const cutAt = (node: Element): HTMLElement | null => {
  const kept = node.closest<HTMLElement>(".keep-tail")
  if (kept) return kept.firstElementChild && isCut(kept.firstElementChild) ? kept : null
  let el: Element | null = node
  for (let i = 0; el && i < CUT_CLIMB; i++, el = el.parentElement) if (isCut(el)) return el
  return null
}
/** What the tip says: the trigger's own words, or else the text it cuts (a focused control's, each one it cuts). */
const labelOf = (trigger: HTMLElement): string => {
  if (trigger.hasAttribute("data-tip")) return normalize(trigger.dataset["tip"] || trigger.getAttribute("aria-label"))
  if (trigger.matches(".keep-tail") || drawsCut(trigger)) return normalize(trigger.textContent)
  const cuts = new Set(Array.from(trigger.querySelectorAll("*")).filter(isCut).map(wholeOf))
  return Array.from(cuts, (el) => normalize(el.textContent)).join(" · ")
}

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)

interface ActiveTip {
  label: string
  shortcut?: string
  instant: boolean
}

export const AppTooltip = () => {
  const [tip, setTip] = createSignal<ActiveTip | null>(null)
  const [open, setOpen] = createSignal(false)
  let el: HTMLDivElement | undefined

  onSettled(() => {
    if (el && "popover" in el) el.popover = "manual"
    let active: HTMLElement | null = null
    let pending: HTMLElement | null = null
    let suppressed: HTMLElement | null = null
    let describedByUs: HTMLElement | null = null
    let openTimer: ReturnType<typeof setTimeout> | undefined
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    let closeListener: ((e: TransitionEvent) => void) | undefined
    let placeFrame: number | undefined
    let pointerModality = false
    let closedAt = 0

    const clearDescribe = () => {
      if (describedByUs?.getAttribute("aria-describedby") === TIP_ID) {
        describedByUs.removeAttribute("aria-describedby")
      }
      describedByUs = null
    }

    const cancelClose = () => {
      if (closeTimer !== undefined) {
        clearTimeout(closeTimer)
        closeTimer = undefined
      }
      if (closeListener && el) {
        el.removeEventListener("transitionend", closeListener)
        closeListener = undefined
      }
    }

    const finishClose = () => {
      cancelClose()
      if (active) return
      setTip(null)
      try {
        if (el?.matches(":popover-open")) el.hidePopover()
      } catch {}
    }

    const observer = new MutationObserver(() => {
      if (!active) return
      if (!active.isConnected) {
        hide(false)
        return
      }
      show(active, true)
    })

    const place = (trigger: HTMLElement) => {
      const node = el
      if (!node) return
      try {
        if (!node.matches(":popover-open")) node.showPopover()
      } catch {
        // Fallback when Popover API is unavailable
      }
      const r = trigger.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) {
        hide(false)
        return
      }
      node.style.left = "0px"
      node.style.top = "0px"
      const t = node.getBoundingClientRect()
      let top = r.top - t.height - OFFSET_PX
      let side: "top" | "bottom" = "top"
      if (top < VIEWPORT_PAD_PX) {
        top = r.bottom + OFFSET_PX
        side = "bottom"
      }
      const maxLeft = Math.max(VIEWPORT_PAD_PX, window.innerWidth - t.width - VIEWPORT_PAD_PX)
      // a control's words sit over its middle; a cut text's start where the text does
      const at = trigger.hasAttribute("data-tip") ? r.left + (r.width - t.width) / 2 : r.left
      const left = Math.min(maxLeft, Math.max(VIEWPORT_PAD_PX, at))
      node.dataset["side"] = side
      node.style.left = `${Math.round(left)}px`
      node.style.top = `${Math.round(top)}px`
    }

    const hide = (recordWarm = true) => {
      clearTimeout(openTimer)
      openTimer = undefined
      if (placeFrame !== undefined) {
        cancelAnimationFrame(placeFrame)
        placeFrame = undefined
      }
      observer.disconnect()
      pending = null
      if (!active) return
      active = null
      clearDescribe()
      if (recordWarm) closedAt = Date.now()
      const current = tip()
      setOpen(false)
      const node = el
      if (!node || !current || current.instant || prefersReducedMotion()) {
        finishClose()
        return
      }
      cancelClose()
      closeListener = (e: TransitionEvent) => {
        if (e.target === node && e.propertyName === "opacity") finishClose()
      }
      node.addEventListener("transitionend", closeListener)
      closeTimer = setTimeout(finishClose, EXIT_FALLBACK_MS)
    }

    const show = (trigger: HTMLElement, instant: boolean) => {
      const label = labelOf(trigger)
      if (!label) {
        hide(false)
        return
      }
      clearTimeout(openTimer)
      openTimer = undefined
      pending = null
      cancelClose()
      if (active !== trigger) {
        clearDescribe()
        observer.disconnect()
        observer.observe(trigger, { attributes: true, attributeFilter: ["data-tip", "data-tip-key", "aria-label"] })
      }
      active = trigger
      // a cut text is whole in the accessibility tree already: only a tip of its own words describes
      const needsDescribe =
        trigger.hasAttribute("data-tip") && !trigger.classList.contains("tip-wrap") && label !== accessibleName(trigger)
      if (needsDescribe && !trigger.hasAttribute("aria-describedby")) {
        trigger.setAttribute("aria-describedby", TIP_ID)
        describedByUs = trigger
      } else if (!needsDescribe && describedByUs === trigger) {
        clearDescribe()
      }
      setTip({ label, shortcut: trigger.dataset["tipKey"] || undefined, instant })
      setOpen(true)
      queueMicrotask(() => {
        if (active === trigger) place(trigger)
      })
    }

    const findTip = (node: EventTarget | null): HTMLElement | null =>
      node instanceof Element ? (node.closest<HTMLElement>("[data-tip]") ?? cutAt(node)) : null
    /** A control the keyboard reached: its tip, or itself when it cuts a text inside. */
    const findFocusTip = (node: EventTarget | null): HTMLElement | null => {
      const tip = findTip(node)
      if (tip || !(node instanceof HTMLElement) || !node.matches("button, a[href], [role=button]")) return tip
      return labelOf(node) ? node : null
    }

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
      // what is left is told by containment: a text may have stopped being cut while its tip was open
      const to = findTip(e.relatedTarget)
      const left = (el: HTMLElement | null) =>
        el !== null && el !== to && e.target instanceof Node && el.contains(e.target)
      if (suppressed && to !== suppressed) suppressed = null
      if (left(pending)) {
        clearTimeout(openTimer)
        openTimer = undefined
        pending = null
      }
      if (left(active)) hide(true)
    }

    const onPointerDown = (e: PointerEvent) => {
      pointerModality = true
      const target = findTip(e.target)
      if (target) suppressed = target
      if (active || pending) hide(false)
    }

    const onFocusIn = (e: FocusEvent) => {
      if (pointerModality) return
      const target = findFocusTip(e.target)
      if (!target || target.matches(":disabled") || !target.matches(":focus-visible")) return
      show(target, Boolean(active))
    }

    const onFocusOut = (e: FocusEvent) => {
      if (active && e.target instanceof Node && active.contains(e.target)) hide(false)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) pointerModality = false
      if (e.key === "Escape" && active) {
        e.preventDefault()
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
      cancelClose()
      observer.disconnect()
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
      data-open={open() ? "" : undefined}
      data-instant={tip()?.instant ? "" : undefined}
    >
      <Show when={tip()}>
        {(s) => (
          <>
            <span class="app-tooltip-label">{s().label}</span>
            <Show when={s().shortcut}>
              {(k) => (
                <kbd class="app-tooltip-key" aria-hidden="true">
                  {formatShortcut(k())}
                </kbd>
              )}
            </Show>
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
      aria-keyshortcuts={props.shortcut ? ariaKeyshortcuts(props.shortcut) : undefined}
      {...rest}
    />
  )
}
