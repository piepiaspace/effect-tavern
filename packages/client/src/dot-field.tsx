// What a picture's frame shows while it has no picture to show (lightbox.tsx `MediaFrame`): a field of dots, at rest over a
// covered one and moving while one loads.
import { createEffect, onSettled, untrack } from "solid-js"
import type { MediaStatus } from "./lightbox.tsx"

export type FrameState = MediaStatus | "masked"

// Stochastic phase-randomized dot lattice (`image-gen-placeholder` recipe, rendered on a single DPR-aware `<canvas>`):
// - At rest (`masked`), holds a frozen frame where each dot rests at the exact opacity & scale (`0.5 - 0.5·cos(2π·frac)`)
//   of its own randomized tempo (`--k` in [0.9, 1.1]) and phase (`--delay` in [0, 6000ms]), with a soft clear pocket
//   behind the centered eye icon so no badge is needed.
// - On pointer hover (`masked`) or while `loading`, wakes seamlessly from that frozen phase with zero snap.
// - On `ready`, CSS cross-fades `.media-field` and `.media-img` through a shared 3px blur.
const DOT_RADIUS = 0.75 // 1.5px diameter
const DOT_PITCH = 5
const DOT_CYCLE_MS = 1400
const DOT_SPREAD = 0.1
const DOT_PHASE_MS = 6000
const ALPHA_BUCKETS = 16
const TAU = Math.PI * 2

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)

const isDarkTheme = (): boolean => {
  if (typeof document === "undefined") return false
  const theme = document.documentElement.dataset.theme
  return theme ? theme === "dark" : Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches)
}
const readInkColor = (dark: boolean): string =>
  (typeof document !== "undefined" && typeof getComputedStyle === "function"
    ? getComputedStyle(document.documentElement).color.trim()
    : "") || (dark ? "#ffffff" : "#141414")

const themeSubscribers = new Set<() => void>()
let themeWatchInstalled = false
const ensureThemeWatch = (): void => {
  if (themeWatchInstalled || typeof document === "undefined") return
  themeWatchInstalled = true
  const notify = () => themeSubscribers.forEach((fn) => fn())
  new MutationObserver(notify).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-theme-rev"],
  })
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", notify)
}

interface DotFieldHandle {
  setState: (next: FrameState) => void
  dispose: () => void
}

const mountDotField = (canvas: HTMLCanvasElement, initialState: FrameState, hasEye: boolean): DotFieldHandle => {
  ensureThemeWatch()
  const host = canvas.parentElement
  let state: FrameState = initialState
  let hovered = false
  let builtW = 0,
    builtH = 0,
    builtDpr = 0,
    count = 0,
    inkColor = ""
  let xs = new Float32Array(0)
  let ys = new Float32Array(0)
  let ks = new Float32Array(0)
  let offsets = new Float32Array(0)
  let pockets = new Float32Array(0)
  let phaseTime = 0
  let pocketMix = initialState === "masked" && hasEye ? 1 : 0
  let energy = initialState === "loading" ? 1 : 0
  let rafId = 0
  let lastTs = 0

  const build = (): boolean => {
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (w < 2 || h < 2) return false
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    if (w === builtW && h === builtH && dpr === builtDpr && count > 0) return true
    builtW = w
    builtH = h
    builtDpr = dpr
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    const cols = Math.max(1, Math.floor(w / DOT_PITCH))
    const rows = Math.max(1, Math.floor(h / DOT_PITCH))
    const offX = (w - (cols - 1) * DOT_PITCH) / 2
    const offY = (h - (rows - 1) * DOT_PITCH) / 2
    const cx = w / 2
    const cy = h / 2
    count = cols * rows
    xs = new Float32Array(count)
    ys = new Float32Array(count)
    ks = new Float32Array(count)
    offsets = new Float32Array(count)
    pockets = new Float32Array(count)
    let idx = 0
    for (let r = 0; r < rows; r++) {
      const y = offY + r * DOT_PITCH
      const dy = y - cy
      for (let c = 0; c < cols; c++) {
        const x = offX + c * DOT_PITCH
        const dx = x - cx
        xs[idx] = x
        ys[idx] = y
        ks[idx] = 1 - DOT_SPREAD + Math.random() * DOT_SPREAD * 2
        offsets[idx] = Math.random() * DOT_PHASE_MS
        const dist = Math.hypot(dx, dy)
        if (dist <= 13) {
          pockets[idx] = 0.06
        } else if (dist < 28) {
          const tNorm = (dist - 13) / 15
          pockets[idx] = 0.06 + 0.94 * (tNorm * tNorm * (3 - 2 * tNorm))
        } else {
          pockets[idx] = 1
        }
        idx++
      }
    }
    return true
  }

  const draw = (): void => {
    if (!build()) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.setTransform(builtDpr, 0, 0, builtDpr, 0, 0)
    ctx.clearRect(0, 0, builtW, builtH)
    const dark = isDarkTheme()
    const basePeak = (dark ? 0.26 : 0.28) + energy * 0.22
    const dotRadius = DOT_RADIUS + energy * 0.22
    ctx.fillStyle = inkColor ||= readInkColor(dark)

    const buckets: number[][] = Array.from({ length: ALPHA_BUCKETS }, () => [])
    for (let i = 0; i < count; i++) {
      const period = DOT_CYCLE_MS * ks[i]
      const frac = ((offsets[i] + phaseTime) % period) / period
      const v = 0.5 - 0.5 * Math.cos(frac * TAU)
      if (v <= 0.03) continue
      const atten = pocketMix > 0 ? 1 - pocketMix * (1 - pockets[i]) : 1
      const a = v * atten
      if (a <= 0.025) continue
      const b = Math.min(ALPHA_BUCKETS - 1, (a * ALPHA_BUCKETS) | 0)
      buckets[b].push(i, dotRadius * v)
    }

    for (let b = 0; b < ALPHA_BUCKETS; b++) {
      const list = buckets[b]
      if (!list.length) continue
      ctx.globalAlpha = basePeak * ((b + 0.5) / ALPHA_BUCKETS)
      ctx.beginPath()
      for (let j = 0; j < list.length; j += 2) {
        const idx = list[j]
        const rad = list[j + 1]
        const x = xs[idx]
        const y = ys[idx]
        ctx.moveTo(x + rad, y)
        ctx.arc(x, y, rad, 0, TAU)
      }
      ctx.fill()
    }
  }

  const targetEnergy = (): number => (state === "loading" || (state === "masked" && hovered) ? 1 : 0)

  const wantsLoop = (): boolean => {
    if (prefersReducedMotion()) return false
    if (state === "loading") return true
    if (state === "masked" && (hovered || energy > 0.01)) return true
    return false
  }

  const stopLoop = (): void => {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    lastTs = 0
  }

  const tick = (ts: number): void => {
    rafId = 0
    if (!wantsLoop()) {
      lastTs = 0
      return
    }
    const dt = lastTs ? Math.min(48, ts - lastTs) : 16
    lastTs = ts
    const speed = state === "loading" ? 1.15 : 0.85 * Math.max(0.25, energy)
    phaseTime += dt * speed
    const targetPocket = state === "masked" && hasEye ? 1 : 0
    pocketMix += (targetPocket - pocketMix) * Math.min(1, dt / 160)
    const goal = targetEnergy()
    energy += (goal - energy) * Math.min(1, dt / 180)
    if (Math.abs(goal - energy) < 0.01) energy = goal
    draw()
    if (wantsLoop()) rafId = requestAnimationFrame(tick)
    else lastTs = 0
  }

  const sync = (): void => {
    const targetPocket = state === "masked" && hasEye ? 1 : 0
    if (!wantsLoop()) {
      stopLoop()
      pocketMix = targetPocket
      energy = targetEnergy()
      if (state === "masked" || state === "loading") draw()
      return
    }
    if (!rafId) rafId = requestAnimationFrame(tick)
  }

  const onEnter = () => ((hovered = true), sync())
  const onLeave = () => ((hovered = false), sync())
  const onTheme = () => {
    inkColor = ""
    if (count > 0 && (state === "masked" || state === "loading")) draw()
  }

  const ro = new ResizeObserver(() => {
    if (state === "masked" || state === "loading") draw()
  })
  ro.observe(canvas)
  themeSubscribers.add(onTheme)
  if (hasEye && host) {
    host.addEventListener("pointerenter", onEnter, { passive: true })
    host.addEventListener("pointerleave", onLeave, { passive: true })
  }
  sync()

  return {
    setState(next) {
      if (next === state) return
      const prev = state
      state = next
      // Keep the frozen frame painted while CSS blurs `.media-field` out on `ready`; redraw immediately on `masked`/`loading`.
      if (next === "masked" || next === "loading") {
        if (prev === "ready" || prev === "error") pocketMix = next === "masked" && hasEye ? 1 : 0
        sync()
      } else {
        stopLoop()
      }
    },
    dispose() {
      stopLoop()
      ro.disconnect()
      themeSubscribers.delete(onTheme)
      if (hasEye && host) {
        host.removeEventListener("pointerenter", onEnter)
        host.removeEventListener("pointerleave", onLeave)
      }
    },
  }
}

export const DotField = (props: { readonly state: FrameState; readonly hasEye: boolean }) => {
  let canvasEl: HTMLCanvasElement | undefined
  let ctrl: DotFieldHandle | undefined
  onSettled(() => {
    if (!canvasEl) return
    ctrl = mountDotField(
      canvasEl,
      untrack(() => props.state),
      untrack(() => props.hasEye),
    )
    return () => {
      ctrl?.dispose()
      ctrl = undefined
    }
  })
  createEffect(
    () => props.state,
    (s) => {
      ctrl?.setState(s)
    },
  )
  return (
    <canvas
      class="media-field"
      aria-hidden="true"
      ref={(el) => {
        canvasEl = el
      }}
    />
  )
}
