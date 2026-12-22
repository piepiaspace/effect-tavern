// Nested corners are concentric: a box whose corner sits inside its container's corner takes the container's radius less
// the gap between them. Measured on the page as it stands, so a new view is held to it by being opened (every-page.tsx).
const CORNERS = [
  ["border-top-left-radius", "left", "top"],
  ["border-top-right-radius", "right", "top"],
  ["border-bottom-left-radius", "left", "bottom"],
  ["border-bottom-right-radius", "right", "bottom"],
] as const
/** From this gap on the two corners no longer read as a pair, and the inner one keeps the radius of its own kind. */
const APART = 12
/** Rounding of a box laid out on a fraction of a pixel. */
const SLACK = 1.01

const clear = (color: string) => color === "transparent" || /[,/]\s*0\)$/.test(color)
const drawn = (el: Element, style: CSSStyleDeclaration) =>
  !clear(style.backgroundColor) ||
  style.backgroundImage !== "none" ||
  style.boxShadow !== "none" ||
  (parseFloat(style.borderTopWidth) > 0 && !clear(style.borderTopColor)) ||
  el.matches("img, video")
/** A key draws its box under the pointer or the focus, even where it draws none at rest. */
const key = (el: Element) => el.matches("button, a[href], [role=button], [role=option]")
const clips = (style: CSSStyleDeclaration) => style.overflowX !== "visible"
const name = (el: Element) => [el.tagName.toLowerCase(), ...[...el.classList].slice(0, 3)].join(".")

const continuous = (style: CSSStyleDeclaration, corner: string) => {
  const shape = style.getPropertyValue(corner.replace("radius", "shape").replace("border", "corner"))
  return shape !== "" && shape !== "round" && shape !== "superellipse(1)"
}
/** The corner on the ruler: a continuous one is drawn longer by `--smooth` (tokens.css). */
const radius = (style: CSSStyleDeclaration, corner: string, box: DOMRect) => {
  const value = style.getPropertyValue(corner).split(" ")[0]
  const length = value.endsWith("%") ? (parseFloat(value) / 100) * box.width : parseFloat(value) || 0
  const smooth = continuous(style, corner) ? parseFloat(style.getPropertyValue("--smooth")) : 1
  return Math.min(length / smooth, box.width / 2, box.height / 2)
}

export const strayCorners = (root: ParentNode = document): string[] => {
  const stray = new Set<string>()
  for (const el of root.querySelectorAll<HTMLElement>("body *")) {
    if (!(el instanceof HTMLElement) || !el.checkVisibility({ visibilityProperty: true })) continue
    const style = getComputedStyle(el)
    if (!drawn(el, style) && !key(el)) continue
    const box = el.getBoundingClientRect()
    if (box.width < 8 || box.height < 8) continue
    for (const [corner] of CORNERS) {
      const length = style.getPropertyValue(corner).split(" ")[0]
      if (!continuous(style, corner) || length === "0px") continue
      const ruler = parseFloat(length) / parseFloat(style.getPropertyValue("--smooth"))
      if (length.endsWith("%") || ruler < 12 || ruler % 4 !== 0)
        stray.add(`${name(el)}: ${length} drawn with a card's continuous corner`)
    }
    let outer = el.parentElement
    let clipped = false
    let around: CSSStyleDeclaration | undefined
    for (; outer && outer !== document.body; outer = outer.parentElement) {
      around = getComputedStyle(outer)
      clipped ||= clips(around)
      if (drawn(outer, around) && CORNERS.some(([corner]) => parseFloat(around!.getPropertyValue(corner)) > 0)) break
    }
    if (!outer || outer === document.body || !around) continue
    const frame = outer.getBoundingClientRect()
    for (const [corner, x, y] of CORNERS) {
      const own = radius(style, corner, box)
      const its = radius(around, corner, frame)
      // a pill or a disc is round by kind, whatever holds it
      if (own >= Math.min(box.width, box.height) / 2 - SLACK || its >= Math.min(frame.width, frame.height) / 2 - SLACK)
        continue
      const dx = Math.abs(box[x] - frame[x])
      const dy = Math.abs(box[y] - frame[y])
      const gap = Math.min(dx, dy)
      if (Math.max(dx, dy) >= Math.min(its, APART)) continue
      if (gap < SLACK && clipped) continue // the container cuts it to its own corner
      const want = its - gap
      if (Math.abs(own - want) > SLACK)
        stray.add(`${name(outer)} (${its}) > ${name(el)}: ${own} at a gap of ${gap}, not ${want}`)
    }
  }
  return [...stray]
}
