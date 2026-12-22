import { createSignal, onSettled } from "solid-js"

/** Watch layout, including late prose layout and composer growth, independently of token arrival. */
export const chatFollow = () => {
  let viewport!: HTMLDivElement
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
    // Read phase: capture all geometry before any scrollTop write to avoid forced sync layout.
    const sh = viewport.scrollHeight
    const ch = viewport.clientHeight
    const st = viewport.scrollTop
    const gap = sh - ch - st
    if (hadPendingScroll) {
      const delta = st - previous
      if (delta < 0 && gap > 0) following = false
      else if (delta > 0 && gap < 40) following = true
    }
    const delay = lastGesture + 150 - performance.now()
    // Write phase: apply scrollTop if following, then update reactive state from already-read geometry.
    if (following && delay > 0) {
      previous = st
      setAway(gap > 120)
      timer = setTimeout(layout, delay)
    } else if (following) {
      const target = Math.max(0, sh - ch)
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
  return {
    away,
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
        })
      },
    },
  }
}
