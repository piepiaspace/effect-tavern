export interface Scheduled {
  (): void
  dispose(): void
}

/** `write` once the hand pauses, and at the latest as the page is hidden or gone: what is typed is kept without a write
 *  for every key. */
export const soon = (write: () => void, ms = 400): Scheduled => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const now = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    write()
  }
  const onVisibility = () => {
    if (document.visibilityState === "hidden") now()
  }
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.addEventListener("pagehide", now)
    document.addEventListener("visibilitychange", onVisibility)
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(now, ms)
  }
  return Object.assign(schedule, {
    dispose: () => {
      clearTimeout(timer)
      timer = undefined
      if (typeof window !== "undefined" && typeof document !== "undefined") {
        window.removeEventListener("pagehide", now)
        document.removeEventListener("visibilitychange", onVisibility)
      }
    },
  })
}
