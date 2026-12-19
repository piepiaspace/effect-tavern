// The reader's per-turn views mount near the viewport only (surfaces.tsx `NodeViewSlots`): one IntersectionObserver
// for all of them.
const callbacks = new WeakMap<Element, (inView: boolean) => void>()
let sharedObserver: IntersectionObserver | null = null

const getSharedObserver = (): IntersectionObserver | null => {
  if (typeof IntersectionObserver !== "function") return null
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          callbacks.get(entry.target)?.(entry.isIntersecting)
        }
      },
      { rootMargin: "600px 0px" },
    )
  }
  return sharedObserver
}

/** Observes visibility of a historical `turn`/`past` view slot via the single shared `IntersectionObserver`. */
export const observeViewport = (el: Element, onChange: (inView: boolean) => void): (() => void) => {
  const obs = getSharedObserver()
  if (!obs) {
    onChange(true)
    return () => {}
  }
  callbacks.set(el, onChange)
  obs.observe(el)
  return () => {
    obs.unobserve(el)
    callbacks.delete(el)
  }
}
