// Frame-budgeted media decode scheduler & shared viewport gate (#313).
// Prevents concurrent image-decode spikes and off-screen canvas/image churn in long media-heavy stories:
// - Off-screen frames stay dormant until within `NEAR_MARGIN` of the viewport.
// - At most `startsPerFrame` new image loads start per animation frame, capped at `maxInFlight`.
// - At most `completionsPerFrame` decoded images commit to `ready` per frame, smoothing GPU upload spikes.
// - Scrolling out of range before a ticket starts cancels it immediately.

export interface MediaSchedulerOptions {
  readonly startsPerFrame?: number
  readonly completionsPerFrame?: number
  readonly maxInFlight?: number
  readonly scheduleFrame?: (cb: () => void) => number
  readonly cancelFrame?: (id: number) => void
}

export interface MediaScheduler {
  /** Queue a media load slot; `onStart` fires when both frame start budget and `maxInFlight` permit.
   *  Returns a cancel function (safe to call whether queued, in-flight, or finished). */
  readonly requestStart: (onStart: () => void) => () => void
  /** Release an in-flight slot (on load, error, or unmount) and optionally queue a frame-budgeted commit callback. */
  readonly finishStart: (token: () => void, onCommit?: () => void) => void
  /** Queue a frame-budgeted completion callback directly (e.g. after `img.decode()`). Returns a cancel function. */
  readonly requestCommit: (onCommit: () => void) => () => void
  /** Current queue/in-flight stats for diagnostics and tests. */
  readonly stats: () => { readonly pendingStarts: number; readonly inFlight: number; readonly pendingCommits: number }
}

interface StartEntry {
  readonly onStart: () => void
  state: "queued" | "active" | "done"
}

interface CommitEntry {
  readonly onCommit: () => void
  cancelled: boolean
}

export const createMediaScheduler = (options: MediaSchedulerOptions = {}): MediaScheduler => {
  const startsPerFrame = Math.max(1, options.startsPerFrame ?? 4)
  const completionsPerFrame = Math.max(1, options.completionsPerFrame ?? 2)
  const maxInFlight = Math.max(1, options.maxInFlight ?? 6)
  const scheduleFrame =
    options.scheduleFrame ??
    ((cb: () => void) =>
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(cb)
        : (setTimeout(cb, 16) as unknown as number))
  const cancelFrame =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id)
      else clearTimeout(id)
    })

  const startQueue: StartEntry[] = []
  const commitQueue: CommitEntry[] = []
  const entriesByCancel = new WeakMap<() => void, StartEntry>()
  let inFlight = 0
  let rafId: number | undefined

  const schedule = () => {
    if (rafId !== undefined) return
    if (commitQueue.length === 0 && (startQueue.length === 0 || inFlight >= maxInFlight)) return
    rafId = scheduleFrame(flush)
  }

  const flush = () => {
    rafId = undefined
    // 1. Commit decoded images within the per-frame completion budget.
    let committed = 0
    while (committed < completionsPerFrame && commitQueue.length > 0) {
      const entry = commitQueue.shift()!
      if (entry.cancelled) continue
      committed++
      entry.onCommit()
    }

    // 2. Start new image loads (newest/nearest first via LIFO so newly scrolled-in frames win) within budget.
    let started = 0
    while (started < startsPerFrame && inFlight < maxInFlight && startQueue.length > 0) {
      const entry = startQueue.pop()!
      if (entry.state !== "queued") continue
      entry.state = "active"
      inFlight++
      started++
      entry.onStart()
    }

    if (commitQueue.length > 0 || (startQueue.length > 0 && inFlight < maxInFlight)) {
      rafId = scheduleFrame(flush)
    }
  }

  const requestStart = (onStart: () => void): (() => void) => {
    const entry: StartEntry = { onStart, state: "queued" }
    startQueue.push(entry)
    const cancel = () => {
      if (entry.state === "done") return
      const wasActive = entry.state === "active"
      entry.state = "done"
      if (wasActive) {
        inFlight = Math.max(0, inFlight - 1)
        schedule()
      }
      if (startQueue.length === 0 && commitQueue.length === 0 && rafId !== undefined) {
        cancelFrame(rafId)
        rafId = undefined
      }
    }
    entriesByCancel.set(cancel, entry)
    schedule()
    return cancel
  }

  const requestCommit = (onCommit: () => void): (() => void) => {
    const entry: CommitEntry = { onCommit, cancelled: false }
    commitQueue.push(entry)
    schedule()
    return () => {
      entry.cancelled = true
    }
  }

  const finishStart = (token: () => void, onCommit?: () => void): void => {
    const entry = entriesByCancel.get(token)
    if (entry && entry.state !== "done") {
      const wasActive = entry.state === "active"
      entry.state = "done"
      if (wasActive) inFlight = Math.max(0, inFlight - 1)
    }
    if (onCommit) requestCommit(onCommit)
    else schedule()
  }

  return {
    requestStart,
    finishStart,
    requestCommit,
    stats: () => ({
      pendingStarts: startQueue.filter((e) => e.state === "queued").length,
      inFlight,
      pendingCommits: commitQueue.filter((e) => !e.cancelled).length,
    }),
  }
}

export const mediaScheduler = createMediaScheduler()

// ── Shared viewport proximity gate ──
// Bucket IntersectionObservers by nearest scroll root so `rootMargin` expands the actual scroll container
// (per W3C IO spec, `rootMargin` only expands `root` and intermediate `overflow: auto/hidden` ancestors clip at 0px).
const NEAR_MARGIN = "480px 0px"
const listeners = new Map<Element, (near: boolean) => void>()
const rootObservers = new WeakMap<Element, IntersectionObserver>()
let viewportObserver: IntersectionObserver | undefined

const findScrollRoot = (el: Element): Element | null => {
  const readerScroll = el.closest(".scroll")
  if (readerScroll) return readerScroll
  let cur = el.parentElement
  while (cur && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur
    cur = cur.parentElement
  }
  return null
}

const makeObserver = (root: Element | null): IntersectionObserver =>
  new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        listeners.get(entry.target)?.(entry.isIntersecting)
      }
    },
    { root, rootMargin: NEAR_MARGIN },
  )

const observerFor = (root: Element | null): IntersectionObserver | undefined => {
  if (typeof IntersectionObserver === "undefined") return undefined
  if (!root) {
    viewportObserver ??= makeObserver(null)
    return viewportObserver
  }
  let io = rootObservers.get(root)
  if (!io) {
    io = makeObserver(root)
    rootObservers.set(root, io)
  }
  return io
}

/** Observe whether `el` is within `NEAR_MARGIN` of its nearest scroll root. Falls back to `true` when IntersectionObserver is absent. */
export const observeNearViewport = (el: Element, onChange: (near: boolean) => void): (() => void) => {
  const io = observerFor(findScrollRoot(el))
  if (!io) {
    onChange(true)
    return () => {}
  }
  listeners.set(el, onChange)
  io.observe(el)
  return () => {
    listeners.delete(el)
    io.unobserve(el)
  }
}
