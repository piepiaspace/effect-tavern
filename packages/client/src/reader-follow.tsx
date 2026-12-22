// Story reader live-edge scroll following, composer lift tracking, and jump-to-latest button (extracted from App.tsx).
// All layout measurements and DOM writes are batched into read-then-write passes with cached element refs.
import { createEffect, createMemo, createSignal, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Down } from "./icons.tsx"
import { stories } from "./library.ts"
import { shownDraft } from "./reveal.ts"
import { scroll } from "./tabs.ts"
import { type Id, log, working } from "./turn-state.ts"

/** Following the live edge the way every chat reader does (Cherry Studio's state, open-claude-ui's constants): one
 *  state that only the user's intent flips. A scroll event the program did not cause is the user's (content growing
 *  under the viewport fires none): past 40px from the bottom they are reading, back within it they follow again;
 *  growth while following sticks to the bottom unless their hand was on the column within 150ms (wheel, touch or
 *  pointer inside it, or a key outside a field; anchoring a turn clears it); the way back shows past 120px. The one
 *  deviation is the anchor: a new turn lands at its own top, where the last section's min-height puts the column's
 *  end at the scroller's bottom, so following holds from there. Programmatic scrolls are instant: a smooth one fires
 *  many events no one could attribute. The scroller is the column (.scroll), never the page. */
export const follow = {
  on: true,
  ours: null as number | null,
  touched: -Infinity,
  landing: false,
  checkout: null as { index: number; top: number | "start" } | null,
}
const stageRefs: { scroll: HTMLElement | null; main: HTMLElement | null; box: HTMLElement | null } = {
  scroll: null,
  main: null,
  box: null,
}
export const scroller = (): HTMLElement => {
  if (!stageRefs.scroll?.isConnected) stageRefs.scroll = document.querySelector<HTMLElement>(".scroll")
  return stageRefs.scroll!
}
const mainHost = (): HTMLElement | null => {
  if (!stageRefs.main?.isConnected) stageRefs.main = document.querySelector<HTMLElement>("main")
  return stageRefs.main
}
const composerBox = (): HTMLElement | null => {
  if (!stageRefs.box?.isConnected) stageRefs.box = document.querySelector<HTMLElement>(".composer .box")
  return stageRefs.box
}
const gap = (s: HTMLElement = scroller()) => s.scrollHeight - s.clientHeight - s.scrollTop
const lastEl = (main: HTMLElement | null = mainHost()): Element | null => {
  if (!main) return null
  let tail: Element | null = null
  let latestSlot: Element | null = null
  for (let el = main.lastElementChild; el; el = el.previousElementSibling) {
    if (el.classList.contains("head-actions")) {
      tail = el
      break
    }
    if (!tail && el.tagName === "SECTION") tail = el
    if (!latestSlot && el.classList.contains("frontend-latest-slot")) latestSlot = el
  }
  let last = tail?.lastElementChild ?? null
  if (last && !last.getClientRects().length) last = last.previousElementSibling // .actions is display: none while editing
  return last ?? latestSlot
}
const hasDraftChild = (main: HTMLElement): boolean => {
  for (let el = main.lastElementChild; el; el = el.previousElementSibling) {
    if (el.classList.contains("draft")) return true
    if (el.tagName === "SECTION") break
  }
  return false
}
/** How much of the latest turn's content is below the viewport. The last section is at least a screen tall so a
 *  turn can land at its top; that filler is not something to jump to, so the way-back button reads the content's end. */
const hidden = (s: HTMLElement = scroller(), main: HTMLElement | null = mainHost()) => {
  const last = lastEl(main)
  return last ? last.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom : gap(s)
}
/** Tracks how far the composer's box rises above its one-line slot into `.scroll` (`--lift`), and hides any turn's
 *  action row the raised box reaches so outer keys never hang beside the narrower box on a wide stage. Strictly
 *  read-before-write: O(1) when the box sits at rest (`lift === 0`), and O(log N) binary search on the ordered
 *  sections when raised, avoiding forced layouts across off-screen `content-visibility: auto` turns. */
let lastLift = -1
let lastFoot: string | null = null
let coveredActions = new Set<HTMLElement>()
interface LiftPlan {
  readonly lift: number
  readonly covered: readonly HTMLElement[]
}
const readLift = (s: HTMLElement, box: HTMLElement | null, scrollDelta = 0, scrollBottom?: number): LiftPlan | null => {
  if (!box) return null
  const sb = scrollBottom ?? s.getBoundingClientRect().bottom
  const bt = box.getBoundingClientRect().top
  const lift = Math.max(0, Math.round(sb - bt))
  const covered: HTMLElement[] = []
  if (lift > 0) {
    const sections = s.firstElementChild?.children
    if (sections && sections.length > 0) {
      const shiftedBt = bt + scrollDelta
      const shiftedSb = sb + scrollDelta
      // Sections are strictly ordered top-to-bottom; binary-search the first section whose bottom clears `shiftedBt - 6`.
      let lo = 0
      let hi = sections.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (sections[mid].getBoundingClientRect().bottom <= shiftedBt - 6) lo = mid + 1
        else hi = mid
      }
      for (let i = lo; i < sections.length; i++) {
        const sec = sections[i]
        const sr = sec.getBoundingClientRect()
        if (sr.top >= shiftedSb) break
        if (sr.bottom > shiftedBt - 6) {
          const a = sec.querySelector<HTMLElement>(":scope > .actions")
          if (a) {
            const ar = a.getBoundingClientRect()
            if (ar.bottom > shiftedBt - 6 && ar.top < shiftedSb) covered.push(a)
          }
        }
      }
    }
  }
  return { lift, covered }
}
const writeLift = (s: HTMLElement, plan: LiftPlan | null) => {
  if (!plan) return
  if (plan.lift !== lastLift) {
    lastLift = plan.lift
    const v = `${plan.lift}px`
    s.style.setProperty("--lift", v)
    s.parentElement?.style.setProperty("--lift", v)
  }
  if (plan.covered.length === 0) {
    if (coveredActions.size > 0) {
      for (const a of coveredActions) a.removeAttribute("data-covered")
      coveredActions.clear()
    }
  } else {
    const nextSet = new Set(plan.covered)
    for (const a of coveredActions) {
      if (!nextSet.has(a)) a.removeAttribute("data-covered")
    }
    for (const a of nextSet) {
      if (!coveredActions.has(a)) a.setAttribute("data-covered", "")
    }
    coveredActions = nextSet
  }
}
/** Clamps `--foot` when the whole story down to its last action row already fits in `.scroll` with at least 12px to
 *  spare, so the 40px reserve for a two-row composer never causes a ghost scroll on a single-screen opening. */
const computeFoot = (
  clientHeight: number,
  mainTop: number,
  lastBottom: number | null,
  hasDraft: boolean,
): string | null => {
  const room = lastBottom !== null && !hasDraft ? clientHeight - (lastBottom - mainTop) : 0
  return room >= 12 && room < 40 ? `${Math.floor(room)}px` : null
}
const writeFoot = (s: HTMLElement, nextFoot: string | null) => {
  if (nextFoot === lastFoot) return
  lastFoot = nextFoot
  if (nextFoot !== null) {
    s.style.setProperty("--foot", nextFoot)
    s.parentElement?.style.setProperty("--foot", nextFoot)
  } else {
    s.style.removeProperty("--foot")
    s.parentElement?.style.removeProperty("--foot")
  }
}
const applyFoot = () => {
  const s = scroller()
  const main = mainHost()
  if (!s || !main) return
  const last = lastEl(main)
  const lastBottom = last ? last.getBoundingClientRect().bottom : null
  writeFoot(s, computeFoot(s.clientHeight, main.getBoundingClientRect().top, lastBottom, hasDraftChild(main)))
}
export const anchor = () => {
  follow.on = true
  follow.touched = -Infinity
  const s = scroller()
  const main = mainHost()
  applyFoot()
  let lastSec: Element | null = null
  if (main) {
    for (let el = main.lastElementChild; el; el = el.previousElementSibling) {
      if (el.tagName === "SECTION") {
        lastSec = el
        break
      }
    }
  }
  lastSec?.scrollIntoView({ block: "start", behavior: "instant" })
  if (s) {
    follow.ours = s.scrollTop
    writeLift(s, readLift(s, composerBox()))
  }
}
const stick = () => {
  const s = scroller()
  const main = mainHost()
  if (!s) return
  // Read phase: measure foot, scroll target, and post-scroll lift before mutating layout.
  const scrollTop = s.scrollTop
  const scrollHeight = s.scrollHeight
  const clientHeight = s.clientHeight
  const scrollBottom = s.getBoundingClientRect().bottom
  const last = lastEl(main)
  const lastBottom = last ? last.getBoundingClientRect().bottom : null
  const mainTop = main ? main.getBoundingClientRect().top : 0
  const nextFoot = main ? computeFoot(clientHeight, mainTop, lastBottom, hasDraftChild(main)) : null
  const targetTop = Math.max(0, scrollHeight - clientHeight)
  const liftPlan = readLift(s, composerBox(), targetTop - scrollTop, scrollBottom)
  // Write phase
  writeFoot(s, nextFoot)
  if (scrollTop !== targetTop) s.scrollTo({ top: targetTop, behavior: "instant" })
  follow.ours = targetTop
  writeLift(s, liftPlan)
}
const hasSelection = () => {
  const sel = document.getSelection?.()
  return Boolean(sel && !sel.isCollapsed)
}
export const Latest = () => {
  const [away, setAway] = createSignal(false)
  const lib = read(stories)
  const all = read(log)
  const shown = read(shownDraft)
  const open = createMemo(() => shown() !== null)
  let settledHead: Id | null = null
  // another story opened: the reader lands at its live edge whatever the hand was doing (the row was just clicked):
  // following is on when its nodes arrive, and that arrival sticks by itself (two stories of one opening are the same
  // height, so the growth the observer would see may never come)
  createEffect(
    () => lib()?.current,
    (cur, prev) => {
      if (prev !== undefined && cur !== prev) {
        follow.on = true
        follow.touched = -Infinity
        follow.landing = true
        follow.checkout = null
        settledHead = null
      }
    },
  )
  createEffect(
    () => {
      const curLog = all()
      const settled = curLog.head !== null && !working() && !open()
      return { curLog, settled }
    },
    ({ curLog, settled }, prev) => {
      if (follow.landing) {
        if (curLog === prev?.curLog) return
        follow.landing = false
        settledHead = settled ? curLog.head : null
        if (!hasSelection()) stick()
        return
      }
      if (!follow.checkout) {
        if (settled && settledHead !== curLog.head) {
          const target = curLog.head
          const frame = requestAnimationFrame(() => {
            if (all().head !== target || settledHead === target) return
            settledHead = target
            if (follow.on && !hasSelection() && performance.now() - follow.touched >= 150) stick()
          })
          return () => cancelAnimationFrame(frame) // the reader may be left before it comes
        }
        return
      }
      if (curLog === prev?.curLog) return
      const { index, top } = follow.checkout
      follow.checkout = null
      settledHead = curLog.head
      follow.touched = performance.now()
      const sec = document.querySelectorAll("main > section")[index]
      if (!sec) return
      if (top === "start") sec.scrollIntoView({ block: "start", behavior: "instant" })
      else scroller().scrollTop += sec.getBoundingClientRect().top - scroller().getBoundingClientRect().top - top
      follow.ours = scroller().scrollTop
      follow.on = gap() <= 2
      setAway(!follow.on && hidden() > 120)
    },
  )
  onSettled(() => {
    const mainEl = document.querySelector<HTMLElement>("main")
    const scrollEl = document.querySelector<HTMLElement>(".scroll")
    const boxEl = document.querySelector<HTMLElement>(".composer .box")
    if (!mainEl || !scrollEl) return
    stageRefs.main = mainEl
    stageRefs.scroll = scrollEl
    stageRefs.box = boxEl
    // Keep the selected text at its viewport position when a settled illustration is inserted above it.
    // The main element can keep its min-height through the insertion, so ResizeObserver alone misses it.
    let selection: { range: Range; top: number } | undefined
    const rememberSelection = () => {
      const sel = document.getSelection()
      selection = undefined
      if (!sel || sel.isCollapsed || !sel.rangeCount) return
      const range = sel.getRangeAt(0)
      if (mainEl.contains(range.commonAncestorContainer)) selection = { range, top: range.getBoundingClientRect().top }
    }
    const mediaChanges = new MutationObserver((changes) => {
      if (!selection || !mainEl.contains(selection.range.commonAncestorContainer)) return
      const isIllustration = (node: globalThis.Node) => node instanceof Element && node.matches(".illust")
      if (!changes.some((change) => [...change.addedNodes, ...change.removedNodes].some(isIllustration))) return
      const delta = selection.range.getBoundingClientRect().top - selection.top
      if (Math.abs(delta) <= 0.5) return
      const top = scrollEl.scrollTop + delta
      // A short last turn can still fit the viewport after the insertion. Give its selected line
      // enough trailing space to reach its previous position before clamping scrollTop.
      const missing = Math.ceil(top - (scrollEl.scrollHeight - scrollEl.clientHeight))
      if (missing > 0) {
        const reserve = Number.parseFloat(scrollEl.style.getPropertyValue("--selection-foot")) || 0
        scrollEl.style.setProperty("--selection-foot", `${reserve + missing}px`)
      }
      scrollEl.scrollTop = top
    })
    const onSelectionChange = () => {
      rememberSelection()
      mediaChanges.disconnect()
      if (!selection) scrollEl.style.removeProperty("--selection-foot")
      if (selection) mediaChanges.observe(mainEl, { childList: true, subtree: true })
    }
    document.addEventListener("selectionchange", onSelectionChange)
    let booted = false
    let lastMainHeight = 0
    let syncFrame: number | undefined
    const scheduleSync = () => {
      if (syncFrame !== undefined) return
      syncFrame = requestAnimationFrame(() => {
        syncFrame = undefined
        // Coalesced read-then-write: measure hidden + lift before applying any DOM mutations.
        const scrollBottom = scrollEl.getBoundingClientRect().bottom
        const last = lastEl(mainEl)
        const hiddenPx = last
          ? last.getBoundingClientRect().bottom - scrollBottom
          : scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop
        const isAway = !follow.on && hiddenPx > 120
        const liftPlan = readLift(scrollEl, composerBox(), 0, scrollBottom)
        writeLift(scrollEl, liftPlan)
        setAway(isAway)
      })
    }
    const onScroll = () => {
      if (selection) rememberSelection()
      const g = scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop
      const t = follow.ours
      follow.ours = null
      if (t === null || Math.abs(scrollEl.scrollTop - t) > 2) follow.on = g <= 40
      scheduleSync()
    }
    const onInput = (e: Event) => {
      const t = e.target as HTMLElement
      const field = t.isContentEditable || t.matches?.("input, textarea")
      if (e.type === "keydown" ? !field : t.closest?.(".scroll")) follow.touched = performance.now()
    }
    // opening included: the first growth is the story loading, and following from the start lands at its live edge;
    // the scroller shrinking is the same event from the other side. Late record/demand amendments on an already-landed
    // turn (no draft and `head === settledHead`) or an active text selection never yank scroll: CSS overflow-anchor
    // keeps the visible prose paragraph stationary.
    const ro = new ResizeObserver(() => {
      // Single read phase: gather all layout geometry before mutating `--foot`, `scrollTop`, or `--lift`.
      const mainHeight = mainEl.offsetHeight
      const mainChanged = booted && mainHeight !== lastMainHeight
      lastMainHeight = mainHeight
      const head = all().head
      const amendedSettledTurn = booted && !open() && mainChanged && head !== null && head === settledHead
      booted = true
      const scrollTop = scrollEl.scrollTop
      const scrollHeight = scrollEl.scrollHeight
      const clientHeight = scrollEl.clientHeight
      const scrollBottom = scrollEl.getBoundingClientRect().bottom
      const mainTop = mainEl.getBoundingClientRect().top
      const last = lastEl(mainEl)
      const lastBottom = last ? last.getBoundingClientRect().bottom : null
      const nextFoot = computeFoot(clientHeight, mainTop, lastBottom, hasDraftChild(mainEl))
      const willStick = !amendedSettledTurn && follow.on && !hasSelection() && performance.now() - follow.touched >= 150
      const targetTop = willStick ? Math.max(0, scrollHeight - clientHeight) : scrollTop
      const scrollDelta = targetTop - scrollTop
      const nextFollow = amendedSettledTurn ? scrollHeight - clientHeight - scrollTop <= 40 : follow.on
      const hiddenPx =
        lastBottom !== null ? lastBottom - scrollDelta - scrollBottom : scrollHeight - clientHeight - targetTop
      const isAway = !nextFollow && hiddenPx > 120
      const liftPlan = readLift(scrollEl, composerBox(), scrollDelta, scrollBottom)
      // Single write phase
      follow.on = nextFollow
      writeFoot(scrollEl, nextFoot)
      if (willStick) {
        if (scrollTop !== targetTop) scrollEl.scrollTo({ top: targetTop, behavior: "instant" })
        follow.ours = targetTop
      }
      writeLift(scrollEl, liftPlan)
      setAway(isAway)
    })
    ro.observe(mainEl)
    ro.observe(scrollEl)
    const boxRo = new ResizeObserver(scheduleSync)
    if (boxEl) boxRo.observe(boxEl)
    // a tab's scroll (tabs.ts): read when it is left; put back on the way in once the story has rendered (after the
    // landing's stick), where following holds only when that is within reach of the end
    scroll.get = () => (scrollEl.isConnected ? scrollEl.scrollTop : 0)
    scroll.set = (top) =>
      void requestAnimationFrame(() => {
        if (!scrollEl.isConnected) return
        follow.landing = false
        follow.checkout = null
        // Read phase before restoring scrollTop and applying foot/lift.
        const scrollTop = scrollEl.scrollTop
        const scrollHeight = scrollEl.scrollHeight
        const clientHeight = scrollEl.clientHeight
        const scrollBottom = scrollEl.getBoundingClientRect().bottom
        const mainTop = mainEl.getBoundingClientRect().top
        const last = lastEl(mainEl)
        const lastBottom = last ? last.getBoundingClientRect().bottom : null
        const nextFoot = computeFoot(clientHeight, mainTop, lastBottom, hasDraftChild(mainEl))
        const clampedTop = Math.max(0, Math.min(top, Math.max(0, scrollHeight - clientHeight)))
        const scrollDelta = clampedTop - scrollTop
        const nextFollow = scrollHeight - clientHeight - clampedTop <= 40
        const hiddenPx =
          lastBottom !== null ? lastBottom - scrollDelta - scrollBottom : scrollHeight - clientHeight - clampedTop
        const liftPlan = readLift(scrollEl, composerBox(), scrollDelta, scrollBottom)
        // Write phase
        writeFoot(scrollEl, nextFoot)
        scrollEl.scrollTop = clampedTop
        follow.ours = clampedTop
        follow.on = nextFollow
        writeLift(scrollEl, liftPlan)
        setAway(!nextFollow && hiddenPx > 120)
      })
    const inputs = ["wheel", "touchmove", "keydown", "pointerdown"] as const
    scrollEl.addEventListener("scroll", onScroll, { passive: true })
    for (const e of inputs) addEventListener(e, onInput, { passive: true })
    return () => {
      scroll.get = () => 0
      scroll.set = () => {}
      if (syncFrame !== undefined) cancelAnimationFrame(syncFrame)
      stageRefs.main = null
      stageRefs.scroll = null
      stageRefs.box = null
      lastLift = -1
      lastFoot = null
      coveredActions.clear()
      document.removeEventListener("selectionchange", onSelectionChange)
      mediaChanges.disconnect()
      ro.disconnect()
      boxRo.disconnect()
      scrollEl.removeEventListener("scroll", onScroll)
      for (const e of inputs) removeEventListener(e, onInput)
    }
  })
  return (
    <Show when={away()}>
      <button
        type="button"
        class="icon latest"
        aria-label={t("app.jumpToLatest")}
        onClick={() => {
          follow.on = true
          stick()
        }}
      >
        <Down />
      </button>
    </Show>
  )
}
