import { createSpring, type Spring } from "./spring.ts"

interface Feel {
  /** Pixels added to the longer side while pressed, capped by `maxScale`. */
  grow: number
  maxScale: number
  /** Pixels of axial rubber stretch along a drag. */
  stretch: number
  /** Max pixel offset following a drag. */
  pull: number
  press: readonly [stiffness: number, damping: number]
  release: readonly [stiffness: number, damping: number]
}

// Both settle without a wobble: a mouse in dense toolbars, and a finger, which covers most of what grows under it.
const POINTER: Feel = { grow: 3.5, maxScale: 1.07, stretch: 3.5, pull: 5, press: [420, 29], release: [230, 23.5] }
const TOUCH: Feel = { grow: 4, maxScale: 1.035, stretch: 5, pull: 7, press: [320, 26], release: [260, 22] }

const TARGET = ".btn, .select-face, .switch, .seg-pill-item, .send"
const NO_STRETCH = ".seg-pill-item"
const DISABLED = ':disabled, [aria-disabled="true"]'
const HELD_MS = 120
const REST: readonly [number, number, number, number] = [1, 1, 0, 0]

interface Session {
  el: HTMLElement
  value: [number, number, number, number]
  springs: [Spring, Spring, Spring, Spring]
  pressed: boolean
  set(next: readonly [number, number, number, number], feel: readonly [number, number]): void
  dispose(): void
}

const sessions = new Map<HTMLElement, Session>()

function matchTarget(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null
  const el =
    node.closest<HTMLElement>(TARGET) ??
    (node.matches(".select") ? node.querySelector<HTMLElement>(".select-face") : null)
  if (!el) return null
  if (node.matches(DISABLED) || el.matches(DISABLED) || el.closest(DISABLED)) return null
  if (node.closest('[data-press="off"], .btn-join') || el.closest('[data-press="off"], .btn-join')) return null
  return el
}

function canStretch(el: HTMLElement): boolean {
  if (el.matches(NO_STRETCH)) return false
  return getComputedStyle(el).getPropertyValue("--press-stretch").trim() !== "none"
}

function scaleFor(width: number, height: number, feel: Feel): number {
  const longest = Math.max(width, height, 1)
  return Math.min(1 + feel.grow / longest, feel.maxScale)
}

/** Pure press kinematics for a pointer dragged `(dx, dy)` from press origin inside a `width x height` box. */
function pressTransform(
  width: number,
  height: number,
  dx: number,
  dy: number,
  feel: Feel,
  stretchable: boolean,
): [scaleX: number, scaleY: number, tx: number, ty: number] {
  const base = scaleFor(width, height, feel)
  if (!stretchable) return [base, base, 0, 0]
  const h = Math.max(height, 1)
  const aspect = Math.max(width, 1) / h
  const sx = dx / aspect
  const length = Math.hypot(sx, dy)
  if (!length) return [base, base, 0, 0]
  const nx = sx / length
  const ny = dy / length
  const rubber = 1 - 1 / (1 + length / h / (5 * aspect))
  const stretch = 1 + (feel.stretch / h) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny))
  const horizontal = Math.abs(nx) > Math.abs(ny)
  return [
    base * (horizontal ? stretch : 1 / stretch),
    base * (horizontal ? 1 / stretch : stretch),
    nx * feel.pull * rubber,
    ny * feel.pull * rubber,
  ]
}

function sessionOf(el: HTMLElement): Session {
  const existing = sessions.get(el)
  if (existing) return existing

  const value: [number, number, number, number] = [1, 1, 0, 0]
  const paint = () => {
    el.style.scale = `${value[0]} ${value[1]}`
    el.style.translate = `${value[2]}px ${value[3]}px`
  }
  const maybeRelease = () => {
    if (session.pressed) return
    if (session.springs.some((s) => s.active)) return
    session.dispose()
  }
  const springs = [0, 1, 2, 3].map((i) =>
    createSpring(
      value[i],
      POINTER.release[0],
      POINTER.release[1],
      (next) => {
        value[i] = next
        paint()
      },
      maybeRelease,
    ),
  ) as [Spring, Spring, Spring, Spring]

  const session: Session = {
    el,
    value,
    springs,
    pressed: false,
    set(next, [stiffness, damping]) {
      el.dataset.springing = ""
      for (let i = 0; i < 4; i++) {
        springs[i].tune(stiffness, damping)
        springs[i].set(next[i])
      }
    },
    dispose() {
      for (const s of springs) s.stop()
      el.style.removeProperty("scale")
      el.style.removeProperty("translate")
      delete el.dataset.springing
      sessions.delete(el)
    },
  }
  sessions.set(el, session)
  return session
}

/** Installs delegated spring press & pointer highlight across controls. Returns a teardown function. */
export function installPress(root: Document = document): () => void {
  let pointer: {
    id: number
    el: HTMLElement
    x: number
    y: number
    box: DOMRect
    feel: Feel
    stretches: boolean
  } | null = null

  let key: { key: string; el: HTMLElement; since: number; timer: number } | null = null

  const updateSpot = (el: HTMLElement, box: DOMRect, clientX: number, clientY: number) => {
    const x = box.width ? ((clientX - box.left) / box.width) * 100 : 50
    const y = box.height ? ((clientY - box.top) / box.height) * 100 : 50
    el.style.setProperty("--press-x", `${x.toFixed(1)}%`)
    el.style.setProperty("--press-y", `${y.toFixed(1)}%`)
  }

  const trackPointer = (event: PointerEvent) => {
    if (!pointer) return
    const { el, box, feel, stretches } = pointer
    updateSpot(el, box, event.clientX, event.clientY)
    const next = pressTransform(
      box.width,
      box.height,
      event.clientX - pointer.x,
      event.clientY - pointer.y,
      feel,
      stretches,
    )
    const s = sessionOf(el)
    s.pressed = true
    s.set(next, feel.press)
  }

  const endPointer = (event?: PointerEvent) => {
    if (!pointer || (event && event.pointerId !== pointer.id)) return
    const { el, feel } = pointer
    pointer = null
    delete el.dataset.pressed
    window.removeEventListener("pointermove", onMove)
    window.removeEventListener("pointerup", endPointer)
    window.removeEventListener("pointercancel", endPointer)
    const s = sessions.get(el)
    if (!s) return
    s.pressed = false
    s.set(REST, feel.release)
  }

  const onMove = (event: PointerEvent) => {
    if (event.pointerId === pointer?.id) trackPointer(event)
  }

  const liftKey = () => {
    if (!key) return
    clearTimeout(key.timer)
    const { el } = key
    key = null
    window.removeEventListener("keyup", onKeyUp)
    if (pointer?.el === el) return
    delete el.dataset.pressed
    const s = sessions.get(el)
    if (!s) return
    s.pressed = false
    s.set(REST, POINTER.release)
  }

  const onKeyUp = (event?: KeyboardEvent) => {
    if (!key || (event && event.key !== key.key)) return
    clearTimeout(key.timer)
    key.timer = window.setTimeout(liftKey, Math.max(0, HELD_MS - (performance.now() - key.since)))
  }

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || pointer) return
    const el = matchTarget(event.target)
    if (!el) return
    liftKey()
    pointer = {
      id: event.pointerId,
      el,
      x: event.clientX,
      y: event.clientY,
      box: el.getBoundingClientRect(),
      feel: event.pointerType === "mouse" ? POINTER : TOUCH,
      stretches: canStretch(el),
    }
    el.dataset.pressed = ""
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", endPointer)
    window.addEventListener("pointercancel", endPointer)
    trackPointer(event)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.repeat || key || pointer || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key !== "Enter" && event.key !== " ") return
    const el = matchTarget(event.target)
    if (!el) return
    if (event.key === " " && el.tagName === "A") return
    const box = el.getBoundingClientRect()
    el.style.setProperty("--press-x", "50%")
    el.style.setProperty("--press-y", "50%")
    el.dataset.pressed = ""
    const grown = scaleFor(box.width, box.height, POINTER)
    const s = sessionOf(el)
    s.pressed = true
    s.set([grown, grown, 0, 0], POINTER.press)
    key = { key: event.key, el, since: performance.now(), timer: 0 }
    window.addEventListener("keyup", onKeyUp)
  }

  const onFocusOut = () => {
    if (key) onKeyUp()
  }

  const onBlur = () => {
    endPointer()
    liftKey()
  }

  root.addEventListener("pointerdown", onPointerDown)
  root.addEventListener("keydown", onKeyDown)
  root.addEventListener("focusout", onFocusOut)
  window.addEventListener("blur", onBlur)

  return () => {
    endPointer()
    liftKey()
    root.removeEventListener("pointerdown", onPointerDown)
    root.removeEventListener("keydown", onKeyDown)
    root.removeEventListener("focusout", onFocusOut)
    window.removeEventListener("blur", onBlur)
    for (const s of sessions.values()) s.dispose()
  }
}
