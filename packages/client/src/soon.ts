/** `write` once the hand pauses, and at the latest as the page is hidden or gone: what is typed is kept without a write
 *  for every key. */
export const soon = (write: () => void, ms = 400): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const now = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    write()
  }
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.addEventListener("pagehide", now)
    document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && now())
  }
  return () => {
    clearTimeout(timer)
    timer = setTimeout(now, ms)
  }
}
