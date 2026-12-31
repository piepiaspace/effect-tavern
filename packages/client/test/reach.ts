// What a page's controls owe the hand and the eye, measured on the page as it stands, so a new view is held to all of it
// by being opened (every-page.tsx): a small key's reach (controls.css, its ring under a finger) never lies over another
// control or that one's ring; a field and what stands beside it are one height, and so are the buttons of a foot or a
// toolbar; no control wears the hand cursor; a settings page's title and what stands under it start on one line; a
// workbench's toolbar and list fill the panel they are on, ending on one line as they start on one; the flow's switches
// stand on one grid; and the two desks laid out as one screen scroll nowhere on a desktop.
import { wide } from "../src/viewport.ts"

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

const TYPED = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="color"]), textarea'
/** Where the placeholder stands for the text itself, at the text's own size: a name, a title, prose, a message. */
const WRITTEN =
  ".input-box.name input, .modal-title-input, .prompt-title-input, .prompt-sec-title-input, .prompt-field-text, .prompt-editor-textarea, .workshop-title, .manuscript, .composer textarea, .cmd-input"

/** Under a finger: what is typed in at less than the 16px iOS zooms a page for, and a field's placeholder that has grown
 *  with it past the interface's own words, in words. */
export const missized = (root: ParentNode = document): string[] => {
  if (!matchMedia("(pointer: coarse)").matches) return []
  const stray = new Set<string>()
  const body = parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.875
  for (const field of all(root, TYPED) as (HTMLInputElement | HTMLTextAreaElement)[]) {
    const own = parseFloat(getComputedStyle(field).fontSize)
    if (own < 16) stray.add(`${name(field)} is typed at ${own}`)
    const said = parseFloat(getComputedStyle(field, "::placeholder").fontSize)
    if (field.placeholder && !field.matches(WRITTEN) && said > body)
      stray.add(`${name(field)} has a placeholder of ${said}`)
  }
  return [...stray]
}

const FEET = ".master-foot, .modal-foot, .drawer-foot, .workbench-toolbar-in"
const PEERS = ".btn, .icon.boxed, .input-box, .select"

/** Fields that are not as tall as what stands beside them, and a foot's or a toolbar's controls that differ from their
 *  neighbours, in words. */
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
  for (const foot of all(root, FEET)) {
    const row = all(foot, PEERS).sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
    for (const [i, one] of row.entries()) {
      const own = one.getBoundingClientRect()
      const next = row.slice(i + 1).find((other) => {
        const its = other.getBoundingClientRect()
        return !one.contains(other) && !other.contains(one) && own.bottom > its.top && its.bottom > own.top
      })
      const its = next?.getBoundingClientRect()
      if (next && its && Math.abs(own.height - its.height) > 1)
        stray.add(`${name(one)} ${own.height} beside ${name(next)} ${its.height}`)
    }
  }
  return [...stray]
}

const PRESSED = 'button, [role="button"], [role="tab"], [role="radio"], [role="option"], summary'

/** Controls that wear the hand cursor, in words: a desktop app's controls keep the arrow. */
export const pointerCursors = (root: ParentNode = document): string[] => [
  ...new Set(
    all(root, PRESSED)
      .filter((el) => getComputedStyle(el).cursor === "pointer")
      .map(name),
  ),
]

/** What a settings page stands on under its head: the page's own blocks, or a pack's toolbar and its list. */
const BLOCKS = ".detail-scroll > *, .workbench-toolbar-in > :first-child, .pack-directory-list > div, .prompt-list > *"

/** Blocks of a settings page, beside its list on a wide screen, that do not start where the page's title does, in words. */
export const offAxis = (root: ParentNode = document): string[] => {
  if (!wide()) return []
  const stray = new Set<string>()
  for (const card of all(root, ".settings .detail-card")) {
    const title = all(card, ".detail-header :is(h2, .input-box.name input)")[0]
    if (!title) continue
    const axis = title.getBoundingClientRect().left + parseFloat(getComputedStyle(title).paddingLeft)
    const blocks = all(card, BLOCKS).filter((block) => block.getBoundingClientRect().width > 0)
    if (!blocks.length) stray.add(`nothing stands under ${name(title)}`)
    for (const block of blocks) {
      const off = block.getBoundingClientRect().left - axis
      if (Math.abs(off) > 2) stray.add(`${name(block)} ${off.toFixed(1)}px off ${name(title)}`)
    }
  }
  return [...stray]
}

/** A workbench's toolbar and list that do not fill the panel they stand in, whichever page it is on, in words. */
export const underfilled = (root: ParentNode = document): string[] => {
  const stray = new Set<string>()
  for (const panel of all(root, ".wpanel:has(> .workbench-toolbar)")) {
    const blocks = all(panel, ".workbench-toolbar-in, .pack-directory-list > div, .prompt-list > div")
    const [first] = blocks
    for (const block of blocks) {
      const box = block.parentElement!
      const pad = getComputedStyle(box)
      const room = box.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight)
      const own = block.getBoundingClientRect()
      if (Math.abs(room - own.width) > 1) stray.add(`${name(block)} ${own.width} wide in ${room}`)
      const off = own.right - first.getBoundingClientRect().right
      if (Math.abs(off) > 1) stray.add(`${name(block)} ends ${off.toFixed(1)}px off the toolbar`)
    }
  }
  return [...stray]
}

const apart = (a: number, b: number) => Math.abs(a - b) > SLACK

/** The flow's switches (policy-fields.tsx) off the grid they stand on, in words: one line down a group, one line across
 *  the groups abreast, rows of one height, and in the workshop the columns of the aliases under them. */
export const offGrid = (root: ParentNode = document): string[] => {
  const stray = new Set<string>()
  for (const scope of all(root, ".policy-scope")) {
    const groups = all(scope, ".policy-group").map((group) => ({
      box: group.getBoundingClientRect(),
      rows: all(group, ".policy-stage").map((row) => row.getBoundingClientRect()),
      switches: all(group, ".switch"),
    }))
    const [first] = groups
    const abreast = groups.every((group) => !apart(group.box.top, first.box.top))
    for (const { rows, switches } of groups)
      for (const [i, key] of switches.entries()) {
        const off = key.getBoundingClientRect().right - switches[0].getBoundingClientRect().right
        if (apart(off, 0)) stray.add(`${name(key)} ${off.toFixed(1)}px off its group's line`)
        if (apart(rows[i].height, first.rows[0].height)) stray.add(`${name(key)} on a row of ${rows[i].height}`)
        if (abreast && apart(rows[i].top, first.rows[i].top)) stray.add(`${name(key)} off the row beside it`)
      }
    if (!abreast || !scope.closest(".workshop-page")) continue
    for (const [i, tile] of all(root, ".workshop-alias-grid > .workshop-alias-tile").entries()) {
      const [own, its] = [tile.getBoundingClientRect(), groups[i].box]
      if (apart(own.left, its.left) || apart(own.right, its.right))
        stray.add(`${name(tile)} at ${own.left}-${own.right} under a group at ${its.left}-${its.right}`)
    }
  }
  return [...stray]
}

/** The card's desk, laid out as one screen on a desktop. */
const ONE_SCREEN = ".workshop-desk, .workshop-aside"

/** What of a one-screen page scrolls or is cut on a desktop, in words. */
export const overflown = (root: ParentNode = document): string[] => {
  if (!wide()) return []
  const over = (box: HTMLElement) => box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth
  const size = (box: HTMLElement) =>
    `${box.scrollWidth}x${box.scrollHeight} in ${box.clientWidth}x${box.clientHeight}, at ${innerWidth}x${innerHeight}`
  return all(root, ONE_SCREEN)
    .filter(over)
    .map((box) => `${name(box)} ${size(box)}`)
}
