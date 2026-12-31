// The player's block shrink-wrapped: a line that fills the column and
// drops two characters onto a second row leaves the bubble wide and mostly empty at its right. pretext measures the
// text off the DOM (`prepare` once per bubble, `measureLineStats` per probe, pure arithmetic after the first), so the
// tightest width that keeps the line count the lane gave can be found by bisection and set on the bubble, and the
// browser wraps the same text into the same number of rows, each about as full as the next. Nothing in the block's
// DOM changes: the width is one inline style on each `.said` (the line's bubble and the note, each to its own words),
// cleared when the block leaves. The lane (the column's width under `LANE`) is read once per resize (one
// ResizeObserver on the reader's `main`), every block refits from it; a font that lands late
// refits too. `tight` is the arithmetic, over any measurer, so test/shrinkwrap.test.ts can walk it without a canvas.
import { measureLineStats, prepare, type PreparedText } from "@chenglou/pretext"

/** What a width does to the text: how many lines, and how wide the widest. */
export interface Stats {
  lineCount: number
  maxLineWidth: number
}

/** The tightest whole-pixel width at which the text keeps the line count it has at `max`, as the widest line of that
 *  wrap plus one pixel of slack (the canvas and the layout engine can differ by a fraction, and the slack keeps the
 *  browser from wrapping a line the arithmetic kept whole), never more than `max`. One line is its own width. */
export const tight = (measure: (width: number) => Stats, max: number): number => {
  const cap = Math.floor(max)
  if (cap <= 0) return 0
  const at = measure(cap)
  if (at.lineCount <= 1) return Math.min(cap, Math.ceil(at.maxLineWidth) + 1)
  // narrower is never fewer lines: the smallest width still on `n` lines is where the count first stops rising
  let lo = 1
  let hi = cap
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (measure(mid).lineCount > at.lineCount) lo = mid + 1
    else hi = mid
  }
  return Math.min(cap, Math.ceil(measure(hi).maxLineWidth) + 1)
}

// ── the blocks on the page ──
const blocks = new Set<HTMLElement>()
const visible = new Set<HTMLElement>()
const fitted = new WeakSet<HTMLElement>()
const texts = new WeakMap<HTMLElement, { font: string; prepared: PreparedText }>()
let column: HTMLElement | null = null
let watching: ResizeObserver | undefined
let observing: IntersectionObserver | undefined
let available = 0 // the player's lane: the column's content width under the cap below, as last read
let observedAvailable = 0 // last lane width processed by refit(); guards ResizeObserver against height-only growth
/** The lane the player's block stands in at the column's right: this share of the column, and no wider than this
 *  many rem. reader.css `.spoke` writes the same cap as its max-width; the two change together. */
const LANE = { share: 0.8, rem: 36 }

/** The canvas font of an element, from the four parts the shorthand needs (the computed shorthand is empty in some
 *  browsers); the same stack the CSS paints with, so the measure is the browser's own. */
const fontOf = (s: CSSStyleDeclaration) => `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`
const pad = (s: CSSStyleDeclaration) => parseFloat(s.paddingLeft) + parseFloat(s.paddingRight)
/** A kind of bubble's font and padding, read once for a batch of fits. A padding read lays its bubble out, even in a
 *  section `content-visibility` skips: one read a bubble laid out the whole story on opening it. */
const kinds = new Map<string, { font: string; pad: number }>()
const kindOf = (bubble: HTMLElement) => {
  let k = kinds.get(bubble.className)
  if (!k) {
    const s = getComputedStyle(bubble)
    if (!kinds.size) queueMicrotask(() => kinds.clear())
    kinds.set(bubble.className, (k = { font: fontOf(s), pad: pad(s) }))
  }
  return k
}
/** Each of the block's pieces (the line's bubble, the note under it) to its own tightest wrap: the bubble hugs its
 *  own words whatever the note's width, and the block is as wide as the wider of them. */
const fit = (block: HTMLElement) => {
  if (available <= 0) return
  fitted.add(block)
  for (const bubble of block.querySelectorAll<HTMLElement>(".said")) {
    // Inline tokens have their own padding and borders; let native layout measure mixed content.
    if (bubble.querySelector(".invocation")) {
      bubble.style.width = ""
      continue
    }
    const { font, pad } = kindOf(bubble)
    const inner = available - pad
    if (inner <= 0) continue
    let t = texts.get(bubble)
    if (!t || t.font !== font) {
      t = { font, prepared: prepare(bubble.textContent ?? "", font, { whiteSpace: "pre-wrap" }) }
      texts.set(bubble, t)
    }
    const { prepared } = t
    const w = tight((width) => measureLineStats(prepared, width), inner) + pad
    bubble.style.width = `${Math.min(available, w)}px`
  }
}
const measureAvailable = (col: HTMLElement): number => {
  const s = getComputedStyle(col)
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
  const content = col.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)
  return Math.min(content * LANE.share, LANE.rem * rem)
}
export const refit = (force = true) => {
  if (!column) return
  const next = measureAvailable(column)
  if (!force && next === observedAvailable) return
  available = next
  observedAvailable = next
  if (observing) {
    // Only refit bubbles near the viewport immediately; off-screen ones refit as they approach it.
    for (const b of blocks) fitted.delete(b)
    for (const b of visible) fit(b)
  } else {
    for (const b of blocks) fit(b)
  }
}

/** A player's block (`.spoke`, holding its `.said` bubbles) once it is in the document: fitted when near the viewport
 *  and on every change of the column's width; returns what lets it go. Pass `eager` for live/head blocks (`<Draft>`
 *  and the landing `<Section>`) so they fit synchronously before paint instead of flashing wide for one IO frame. */
export const shrinkwrap = (block: HTMLElement, eager = false): (() => void) => {
  blocks.add(block)
  const nextColumn = block.closest<HTMLElement>(".reader-flow, .chat-flow")
  if (nextColumn && (!watching || nextColumn !== column)) {
    watching?.disconnect()
    observing?.disconnect()
    watching = undefined
    observing = undefined
    visible.clear()
    column = nextColumn
    available = 0
    observedAvailable = 0
    const root = column.closest(".scroll")
    if (root && typeof IntersectionObserver !== "undefined") {
      observing = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const el = entry.target as HTMLElement
            if (entry.isIntersecting) {
              visible.add(el)
              if (!fitted.has(el)) fit(el)
            } else {
              visible.delete(el)
            }
          }
        },
        { root, rootMargin: "600px 0px" },
      )
    }
    watching = new ResizeObserver(() => refit(false))
    watching.observe(column) // fires once on observe: the first fit of every block registered by then
    void document.fonts?.ready.then(() => refit(true))
  }
  if (eager && column) {
    if (available <= 0) available = measureAvailable(column)
    fit(block)
  }
  if (observing) {
    observing.observe(block)
  } else if (!eager && available > 0) {
    fit(block)
  }
  return () => {
    blocks.delete(block)
    visible.delete(block)
    fitted.delete(block)
    observing?.unobserve(block)
    for (const bubble of block.querySelectorAll<HTMLElement>(".said")) bubble.style.width = ""
  }
}
