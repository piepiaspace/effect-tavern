// Two things a row of controls owes the hand, measured on the page as it stands, so a new view is held to both by being
// opened (every-page.tsx): a small key's reach (controls.css, its ring under a finger) never lies over another control
// or that one's ring, and a field and what stands beside it are one height.
const SLACK = 0.6

const name = (el: Element) => {
  const said = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 16)
  return `${[el.tagName.toLowerCase(), ...[...el.classList].slice(0, 3)].join(".")} "${said}"`
}
const shown = (el: HTMLElement) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
const all = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].filter(shown)

const SMALL = ".icon.sm, .btn.sm"
/** Not under a page or a panel over it: a press at its middle is its own. */
const uncovered = (el: HTMLElement) => {
  const box = el.getBoundingClientRect()
  return el.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2))
}
/** Where a press lands on it: its face, and the ring around it where it has one. */
const reach = (el: HTMLElement): DOMRect => {
  const face = el.getBoundingClientRect()
  if (!el.matches(SMALL)) return face
  const ring = getComputedStyle(el, el.matches(".btn") ? "::before" : "::after")
  if (ring.content === "none" || ring.position !== "absolute") return face
  const [left, right, top, bottom] = [ring.left, ring.right, ring.top, ring.bottom].map(parseFloat)
  return new DOMRect(face.left + left, face.top + top, face.width - left - right, face.height - top - bottom)
}

/** Small keys whose reach lies over another control, in words. */
export const overreach = (root: ParentNode = document): string[] => {
  const stray = new Set<string>()
  const controls = all(root, "button, a[href], input, textarea").filter(uncovered)
  for (const key of all(root, SMALL)) {
    const own = reach(key)
    for (const other of controls) {
      if (other === key || key.contains(other) || other.contains(key)) continue
      const its = reach(other)
      const x = Math.min(own.right, its.right) - Math.max(own.left, its.left)
      const y = Math.min(own.bottom, its.bottom) - Math.max(own.top, its.top)
      if (x > SLACK && y > SLACK) stray.add(`${name(key)} over ${name(other)} by ${x.toFixed(1)}x${y.toFixed(1)}`)
    }
  }
  return [...stray]
}

const FIELDS = "input.field, .input-box:not(.name), .select, .stepper-group"
const BESIDE = `${FIELDS}, .btn, .icon.boxed`

/** Fields that are not as tall as what stands beside them, in words. */
export const ragged = (root: ParentNode = document): string[] => {
  const stray = new Set<string>()
  for (const field of all(root, FIELDS)) {
    const own = field.getBoundingClientRect()
    for (const other of field.parentElement?.children ?? []) {
      if (other === field || !(other instanceof HTMLElement) || !other.matches(BESIDE) || !shown(other)) continue
      const its = other.getBoundingClientRect()
      const level = own.bottom > its.top && its.bottom > own.top
      if (level && Math.abs(own.height - its.height) > SLACK)
        stray.add(`${name(field)} ${own.height} beside ${name(other)} ${its.height}`)
    }
  }
  return [...stray]
}
