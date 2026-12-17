import { CLOCKED } from "./clocked.ts"
// What a browser fixture waits for instead of a fixed delay: a condition, checked every frame, or the page at rest.
const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
/** The waits that ran out: test/ui.ts reads them from a page that never got to report. */
const ranOut: string[] = []
Object.assign(globalThis, { ranOut })
/** Every frame until `ok()` holds; false once `ms` has passed without it (the caller's check then fails in its words).
 *  The first look is a frame on, so what was just done has reached the page. The limit is for a busy machine: only a
 *  failure waits it out. */
export const until = async (ok: () => unknown, ms = 10_000) => {
  const end = performance.now() + ms
  await frame()
  while (!ok()) {
    if (performance.now() > end) {
      ranOut.push(ok.toString().replace(/\s+/g, " ").slice(0, 160))
      return false
    }
    await frame()
  }
  return true
}
let flying = 0
/** The stand-in server, counted: `quiet` waits for what it has not answered yet. */
export const tracked = (serve: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      flying++
      try {
        return await serve(input, init)
      } finally {
        flying--
      }
    },
    { preconnect: () => {} },
  )
/** An answer the fixture holds back on purpose: the page is at rest while it waits, as far as `quiet` goes. */
export const withheld = async <T>(answer: Promise<T>): Promise<T> => {
  flying--
  try {
    return await answer
  } finally {
    flying++
  }
}
const moving = () =>
  document
    .getAnimations()
    .filter(
      (a) =>
        a.playState === "running" &&
        a.timeline instanceof DocumentTimeline &&
        a.effect?.getTiming().iterations !== Infinity,
    )
/** The page at rest: no request unanswered, no finite time-based animation running, three frames in a row. Throws when
 *  it never rests: a check after it would read a page still on its way. */
export const quiet = async () => {
  let still = 0
  const rested = await until(() => {
    still = flying > 0 || moving().length > 0 ? 0 : still + 1
    return still >= 3
  })
  if (!rested) throw new Error(`the page never came to rest: ${flying} unanswered, ${moving().length} animating`)
}
/** Timers of exactly `ms` (an autosave's wait for the next edit), run by the returned call instead of waited for; left
 *  alone they fire on time, so an edit still waits while the fixture does something else. */
export const due = (ms: number): (() => void) => {
  const waiting = new Map<number, () => void>()
  const set = window.setTimeout.bind(window)
  const clear = window.clearTimeout.bind(window)
  const later = (run: TimerHandler, after?: number, ...args: unknown[]): number => {
    if (after !== ms || typeof run !== "function") return set(run, after, ...args)
    const fire = () => {
      waiting.delete(id)
      run(...args)
    }
    const id = set(fire, after)
    waiting.set(id, fire)
    return id
  }
  Object.assign(window, {
    setTimeout: later,
    clearTimeout: (id?: number) => {
      if (id !== undefined) waiting.delete(id)
      clear(id)
    },
  })
  return () => {
    for (const [id, fire] of waiting) {
      clear(id)
      fire()
    }
  }
}
/** The first touch, stood in for: headless Chrome is never pressed, so `navigator.userActivation` stays false and the
 *  system back (src/back.ts) would hold its history entries back, as it does on a cold start. */
export const touch = () => {
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { hasBeenActive: true } })
  document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
}

/** What a fixture's diagnostics gate fails on: all but the `CLOCKED` ones. */
export const defects = <D extends { code: string }>(found: readonly D[]): D[] =>
  found.filter((d) => !(CLOCKED as readonly string[]).includes(d.code))
