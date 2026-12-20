import { createSignal, onSettled } from "solid-js"

/** Watch layout, including late prose layout and composer growth, independently of token arrival. */
export const chatFollow = () => {
  let viewport!: HTMLDivElement
  let following = true
  let lastGesture = -Infinity
  let previous = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const [away, setAway] = createSignal(false)
  const measure = () => {
    previous = viewport.scrollTop
    const gap = viewport.scrollHeight - viewport.clientHeight - previous
    setAway(gap > 120)
    return gap
  }
  const layout = () => {
    clearTimeout(timer)
    const delay = lastGesture + 150 - performance.now()
    if (following && delay > 0) timer = setTimeout(layout, delay)
    else if (following) viewport.scrollTop = viewport.scrollHeight
    measure()
  }
  const follow = () => {
    following = true
    lastGesture = -Infinity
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
        const delta = viewport.scrollTop - previous
        const gap = measure()
        if (delta < 0 && gap > 0) pause()
        if (delta > 0 && gap < 40) following = true
      },
    },
  }
}
