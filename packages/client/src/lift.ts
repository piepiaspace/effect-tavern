// How far the composer's box rises above its one-line slot into `.scroll` (`--lift`), one per scroller: the story's
// (reader-follow.tsx) and the free chat's (chat-follow.ts). It hides any turn's action row the raised box reaches, so
// outer keys never hang beside the narrower box on a wide stage. Strictly read-before-write: O(1) when the box sits at
// rest (`lift === 0`), and O(log N) binary search on the ordered sections when raised, avoiding forced layouts across
// off-screen `content-visibility: auto` turns.
interface LiftPlan {
  readonly lift: number
  readonly covered: readonly HTMLElement[]
}
/** How far `box` stands above the foot of `s`. */
export const liftOf = (s: HTMLElement, box: HTMLElement, foot = s.getBoundingClientRect().bottom): number =>
  Math.max(0, Math.round(foot - box.getBoundingClientRect().top))

export const createLift = () => {
  let last = -1
  let coveredActions = new Set<HTMLElement>()
  /** `scrollDelta`: how far the scroller is about to be scrolled. */
  const read = (s: HTMLElement, box: HTMLElement | null, scrollDelta = 0, scrollBottom?: number): LiftPlan | null => {
    if (!box) return null
    const sb = scrollBottom ?? s.getBoundingClientRect().bottom
    const bt = box.getBoundingClientRect().top
    const lift = liftOf(s, box, sb)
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
  const write = (s: HTMLElement, plan: LiftPlan | null) => {
    if (!plan) return
    if (plan.lift !== last) {
      last = plan.lift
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
  return {
    read,
    write,
    /** The lift last written. */
    now: () => Math.max(0, last),
    /** The scroller is gone. */
    reset: () => {
      last = -1
      coveredActions.clear()
    },
  }
}
