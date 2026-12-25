import { createSignal, onSettled } from "solid-js"
import { createLift, liftOf } from "./lift.ts"

/** Watch layout, including late prose layout and composer growth, independently of token arrival. */
export const chatFollow = () => {
  let viewport!: HTMLDivElement
  /** What stands over the foot of the page: the composer's box, and a question over it. */
  const raised = new Set<HTMLElement>()
  const top = (el: HTMLElement) => el.getBoundingClientRect().top
  const over = () => [...raised].reduce<HTMLElement | null>((a, el) => (a && top(a) <= top(el) ? a : el), null)
  const rise = createLift()
  let following = true
  let lastGesture = -Infinity
  let previous = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let scrollFrame: number | undefined
  const [away, setAway] = createSignal(false)
  const cancelScrollFrame = () => {
    if (scrollFrame !== undefined) {
      cancelAnimationFrame(scrollFrame)
      scrollFrame = undefined
    }
  }
  const measure = () => {
    const st = viewport.scrollTop
    previous = st
    const gap = viewport.scrollHeight - viewport.clientHeight - st
    setAway(gap > 120)
    return gap
  }
  const layout = () => {
    clearTimeout(timer)
    if (!viewport) return
    const hadPendingScroll = scrollFrame !== undefined
    cancelScrollFrame()
    const box = over()
    // Read phase: capture all geometry before any scrollTop write to avoid forced sync layout.
    // The flow's foot grows with the box over it (chat.css), so what the box is about to add counts already.
    const grown = (box ? liftOf(viewport, box) : 0) - rise.now()
    const sh = viewport.scrollHeight + grown
    const ch = viewport.clientHeight
    const st = viewport.scrollTop
    const gap = sh - ch - st
    if (hadPendingScroll) {
      const delta = st - previous
      if (delta < 0 && gap > 0) following = false
      else if (delta > 0 && gap < 40) following = true
    }
    const delay = lastGesture + 150 - performance.now()
    const target = following && delay <= 0 ? Math.max(0, sh - ch) : st
    rise.write(viewport, box ? rise.read(viewport, box, target - st) : { lift: 0, covered: [] })
    // Write phase: apply scrollTop if following, then update reactive state from already-read geometry.
    if (following && delay > 0) {
      previous = st
      setAway(gap > 120)
      timer = setTimeout(layout, delay)
    } else if (following) {
      if (st !== target) viewport.scrollTop = target
      previous = target
      setAway(false)
    } else {
      previous = st
      setAway(gap > 120)
    }
  }
  const follow = () => {
    following = true
    lastGesture = -Infinity
    cancelScrollFrame()
    layout()
  }
  const pause = () => {
    clearTimeout(timer)
    following = false
  }
  const gesture = () => {
    lastGesture = performance.now()
  }
  onSettled(() => {
    const observer = new ResizeObserver(layout)
    observer.observe(viewport)
    observer.observe(viewport.firstElementChild!)
    return () => {
      observer.disconnect()
      clearTimeout(timer)
      cancelScrollFrame()
    }
  })
  /** Something raised over the foot, for as long as it is on the page. */
  const under = (el: HTMLElement) => {
    raised.add(el)
    const observer = new ResizeObserver(layout)
    observer.observe(el)
    return () => {
      observer.disconnect()
      raised.delete(el)
      if (viewport.isConnected) layout()
    }
  }
  return {
    away,
    under,
    follow,
    pause,
    jump: () => {
      const ask = viewport.querySelector(".chat-ask")
      if (ask) {
        pause()
        ask.scrollIntoView({ block: "center" })
      } else follow()
    },
    events: {
      ref: (el: HTMLDivElement) => {
        viewport = el
      },
      onWheel: (event: WheelEvent) => {
        gesture()
        if (event.deltaY < 0) pause()
        else if (event.deltaY > 0 && measure() < 40) following = true
      },
      onTouchMove: gesture,
      onScroll: () => {
        if (scrollFrame !== undefined) return
        scrollFrame = requestAnimationFrame(() => {
          scrollFrame = undefined
          if (!viewport) return
          const st = viewport.scrollTop
          const delta = st - previous
          previous = st
          const gap = viewport.scrollHeight - viewport.clientHeight - st
          if (delta < 0 && gap > 0) pause()
          if (delta > 0 && gap < 40) following = true
          setAway(gap > 120)
          rise.write(viewport, rise.read(viewport, over()))
        })
      },
    },
  }
}
