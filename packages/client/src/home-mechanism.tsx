// Reusable interactive mechanical stage for Home: hosts any HomeFigure inside the shared HairlineFrame, driving
// spring-damped kinematics, adaptive 24fps/60fps rAF scheduling, pointer parallax, Web Audio clockwork soundscape,
// telemetry readout, and WCAG 2.2.2 motion/sound controls. Zero figure-specific geometry lives here.
// Two tiers, chosen once by the pointer (viewport.ts `hovers`). Idle is every device's: the wheel turns, the iris breathes, the
// vernier and the dial sway, the readout counts, and the sound plays its scene. Under a mouse the mechanism also
// answers: parallax, hover, the composer's keystrokes and focus, and what those do to the sound. A touch screen gets
// the idle tier and nothing else; no input is bound there, so there is nothing for a finger to collide with.
import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from "solid-js"
import { HairlineFrame, type DirtyCheck, type FigureRig, type HomeFigure, type StageState } from "./home-figure.tsx"
import { DEFAULT_SOUND_PROFILE, type MechanicalSound } from "./home-sound.ts"
import { active } from "./host.ts"
import { Pause, Play, SoundOff, SoundOn } from "./icons.tsx"
import { phrase, t } from "./i18n.ts"
import { Tip } from "./tooltip.tsx"
import { hovers } from "./viewport.ts"

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

const DEFAULT_IDLE_SPEED = 5.4 // deg/s calm meditative cadence
const IDLE_INTERVAL_MS = 1000 / 24 // 24fps cinema cadence while idling (~60% less work than 60fps)
// The idle tier's frame gate on a touch screen. It rounds up to whole display frames: about 20 drawn a second at 60 Hz.
const TOUCH_INTERVAL_MS = 1000 / 30

type Readout = (s: StageState) => string
const defaultReadout: Readout = (s) => {
  const normAngle = (((s.theta % 360) + 360) % 360).toFixed(1).padStart(5, "0")
  const aperture = (1 + s.iris * 0.35).toFixed(2)
  return `${normAngle}° · ${aperture}×`
}
/** A figure's readout, its words in the locale in force (a tracked read) and its numbers the frame's. */
const readoutOf = (figure: HomeFigure | null): Readout => {
  if (!figure?.readout) return defaultReadout
  const { message, values } = figure.readout
  const say = phrase(message)
  return (s) => say(values(s))
}

export const HomeMechanism = (props: {
  /** Active mechanical figure definition (null briefly while a saved non-default figure chunk loads). */
  figure: HomeFigure | null
  /** Current figure index (0-based) and total count for subtle telemetry orientation. */
  index: number
  total: number
  /** Switch direction for directional entrance animation ("next" | "prev" | "none"). */
  dir: "next" | "prev" | "none"
  /** Step to the previous or next figure (e.g. from the telemetry index pill). */
  onStep: (delta: -1 | 1) => void
  /** Incremented on each keystroke in the home composer to nudge the mechanism forward (under a mouse). */
  pulse: number
  /** True while the home composer has focus (gently opens the aperture/iris, under a mouse). */
  focused: boolean
  /** Dark theme flag for emblem blend-mode inversion. */
  dark: boolean
  /** Shared musical clockwork Web Audio engine owned by Home. */
  sound: MechanicalSound
}) => {
  const answers = hovers()
  const [paused, setPaused] = createSignal(reducedMotion())
  const [soundOn, setSoundOn] = createSignal(false)
  // Covered: a modal layer is open over the page (a sheet, a dialog, the phone's drawer), which @ui-sdk shows by making
  // everything outside it inert. A page over home unmounts it instead (App.tsx), which stops it the same way.
  const [covered, setCovered] = createSignal(false)
  // Watched: the window is the active one and shown (host.ts `active`), and nothing covers the mechanism. While it is
  // not, no frame is drawn and the sound is suspended; both start again when it is.
  const watched = createMemo(() => active() && !covered())

  let rootEl: HTMLDivElement | undefined
  let frameEl: HTMLDivElement | undefined
  let reticleSvg: SVGSVGElement | undefined
  let vernierArc: SVGGElement | undefined
  let readoutEl: HTMLSpanElement | undefined

  let activeRig: FigureRig | null = null
  let activeFigure: HomeFigure | null = null
  const dirtyCache = new Map<string, number>()

  const dirty: DirtyCheck = (key, value, eps) => {
    const prev = dirtyCache.get(key)
    if (prev !== undefined && Math.abs(value - prev) <= eps) return false
    dirtyCache.set(key, value)
    return true
  }

  // Shared kinematic state kept outside Solid reactivity for zero per-frame reactive churn
  const phys: StageState & {
    targetPx: number
    targetPy: number
    lastMove: number
    rawEnergy: number
    dampedEnergy: number
    paused: boolean
    watched: boolean
  } = {
    theta: 0,
    vel: 0,
    px: 0,
    py: 0,
    iris: 0,
    dial: 0,
    vernier: -35,
    hovered: false,
    focused: false,
    hasPointer: false,
    targetPx: 0,
    targetPy: 0,
    lastMove: -Infinity,
    rawEnergy: 0,
    dampedEnergy: 0,
    paused: reducedMotion(),
    watched: untrack(() => watched()), // as of now; the effect on `watched` below follows it
  }

  const clamp1 = (v: number) => Math.max(-1, Math.min(1, v))
  /** Mouse parallax: aims the vernier and the dial, moves the figure's glints, warms the sound, and shifts the
   *  page's sheen. */
  let pageEl: HTMLElement | null = null
  const page = () => (pageEl ??= rootEl?.closest<HTMLElement>(".home-page") ?? null)
  let lastClientX: number | null = null
  let lastClientY: number | null = null
  const aim = (e: PointerEvent, box: HTMLElement | null | undefined, cy: number) => {
    const r = box?.getBoundingClientRect()
    if (!r?.width || !r.height) return
    const now = performance.now()
    if (lastClientX !== null && lastClientY !== null) {
      const dx = e.clientX - lastClientX
      const dy = e.clientY - lastClientY
      const dt = Math.max(8, now - phys.lastMove)
      const speed = Math.hypot(dx, dy) / dt // px/ms
      phys.rawEnergy = Math.min(1, phys.rawEnergy * 0.4 + Math.min(1, speed * 0.55) * 0.6)
    }
    lastClientX = e.clientX
    lastClientY = e.clientY
    const anchor = rootEl?.getBoundingClientRect()
    const cx = anchor?.width ? anchor.left + anchor.width * 0.5 : r.left + r.width * 0.5
    const cyPx = anchor?.height ? anchor.top + anchor.height * 0.5 : r.top + r.height * cy
    const rx = Math.max(140, Math.min(r.width * 0.34, 340))
    const ry = Math.max(140, Math.min(r.height * 0.36, 280))
    phys.targetPx = clamp1(Math.tanh(((e.clientX - cx) / rx) * 1.15))
    phys.targetPy = clamp1(Math.tanh(((e.clientY - cyPx) / ry) * 1.15))
    phys.hasPointer = true
    phys.lastMove = now
    props.sound.setWarmth(phys.targetPx)
    const p = page()
    const pr = box === p ? r : p?.getBoundingClientRect()
    if (!p || !pr?.width || !pr.height) return
    p.style.setProperty("--home-px", `${(((e.clientX - pr.left) / pr.width) * 100).toFixed(1)}%`)
    p.style.setProperty("--home-py", `${(((e.clientY - pr.top) / pr.height) * 100).toFixed(1)}%`)
    p.style.setProperty("--home-spot", "1")
  }
  const unaim = () => {
    lastClientX = null
    lastClientY = null
    phys.targetPx = 0
    phys.targetPy = 0
    phys.hasPointer = false
    phys.lastMove = performance.now()
    props.sound.setWarmth(0)
    page()?.style.setProperty("--home-spot", "0")
  }

  let wake: (() => void) | undefined
  let halt: (() => void) | undefined
  let bindFigure: ((fig: HomeFigure | null) => void) | undefined

  const shouldRun = () => !phys.paused && phys.watched && !document.hidden
  // The readout is written by hand on the frames, so its words come tracked: another figure or language brings another
  let readout = defaultReadout
  const updateReadout = () => {
    if (readoutEl) readoutEl.textContent = readout(phys)
  }
  createEffect(
    () => readoutOf(props.figure),
    (next) => {
      readout = next
      updateReadout()
    },
  )

  const syncAudio = () => {
    if (shouldRun()) props.sound.resume()
    else props.sound.suspend()
  }

  // Re-bind the figure rig & musical theme whenever props.figure switches (after Show mounts the new SVG subtree)
  createEffect(
    () => props.figure,
    (fig, prev) => {
      activeFigure = fig
      if (fig) {
        props.sound.setProfile(fig.sound ?? DEFAULT_SOUND_PROFILE)
        if (prev && prev !== fig && shouldRun()) props.sound.detent("engage")
      }
      queueMicrotask(() => {
        if (activeFigure === fig) bindFigure?.(fig)
      })
    },
  )

  if (answers) {
    createEffect(
      () => props.pulse,
      (cur, prev) => {
        if (prev !== undefined && cur > prev && !phys.paused) {
          phys.vel = Math.min(phys.vel + 18, 65)
          wake?.()
        }
      },
    )

    createEffect(
      () => props.focused,
      (f, prev) => {
        phys.focused = f
        if (prev !== undefined && f !== prev) {
          if (shouldRun()) props.sound.iris(f)
          wake?.()
        }
      },
    )
  }

  createEffect(
    () => paused(),
    (p) => {
      phys.paused = p
      syncAudio()
      if (p) updateReadout()
      else wake?.()
    },
  )

  createEffect(watched, (w) => {
    if (!w) {
      phys.hovered = false
      unaim()
    }
    phys.watched = w
    syncAudio()
    if (w) wake?.()
    else halt?.()
  })

  onSettled(() => {
    let raf = 0
    let last = performance.now()
    let lastDraw = 0
    let lastReadout = 0
    const page = rootEl?.closest<HTMLElement>(".home-page") ?? null

    const applyStage = () => {
      const fig = activeFigure
      if (vernierArc && fig && dirty("vernier", phys.vernier, 0.05)) {
        vernierArc.setAttribute("transform", `rotate(${phys.vernier.toFixed(2)} ${fig.frame.cx} ${fig.frame.cy})`)
      }
      if (answers && (dirty("px", phys.px, 0.002) || dirty("py", phys.py, 0.002))) {
        if (frameEl) {
          frameEl.style.transform = `perspective(720px) translate3d(${(phys.px * 11).toFixed(2)}px, ${(phys.py * 9).toFixed(2)}px, 0) rotateY(${(phys.px * 7.5).toFixed(2)}deg) rotateX(${(-phys.py * 6).toFixed(2)}deg)`
        }
        if (reticleSvg) {
          reticleSvg.style.transform = `translate3d(${(-phys.px * 7.5).toFixed(2)}px, ${(-phys.py * 5.5).toFixed(2)}px, 0)`
        }
      }
      activeRig?.apply(phys, dirty)
    }

    bindFigure = (fig: HomeFigure | null) => {
      dirtyCache.clear()
      if (!fig) {
        activeRig = null
        return
      }
      const svg = frameEl?.querySelector<SVGSVGElement>("svg.home-emblem")
      activeRig = svg && reticleSvg ? fig.createRig(svg, reticleSvg) : null
      applyStage()
    }

    const stopLoop = () => {
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
    }

    const startLoop = () => {
      if (raf || !shouldRun()) return
      last = performance.now()
      raf = requestAnimationFrame(step)
    }

    wake = startLoop
    halt = stopLoop

    const step = (now: number) => {
      raf = 0
      if (!shouldRun()) return

      const breath = (Math.sin(now * 0.0011) + 1) * 0.12
      const irisTarget = (phys.focused ? 0.65 : 0) + (phys.hovered ? 0.35 : 0) + breath
      const targetVernier = phys.hasPointer
        ? (Math.atan2(phys.targetPy, phys.targetPx) * 180) / Math.PI
        : -35 + Math.sin(now * 0.00045) * 28
      const vernierDiff = ((targetVernier - phys.vernier + 540) % 360) - 180
      const dialTarget = phys.hasPointer ? phys.px * 22 : Math.sin(now * 0.0005) * 3

      // Boost to 60fps only while pointer recently moved, typing impulse is decaying, or springs are still settling;
      // once settled, drop back to calm 24fps cinema idle even if the pointer remains stationary on the page.
      const interacting =
        now - phys.lastMove < 450 ||
        phys.vel > 0.4 ||
        Math.abs(phys.targetPx - phys.px) > 0.008 ||
        Math.abs(phys.targetPy - phys.py) > 0.008 ||
        Math.abs(vernierDiff) > 0.25 ||
        Math.abs(dialTarget - phys.dial) > 0.12
      const minInterval = !answers ? TOUCH_INTERVAL_MS : interacting ? 0 : IDLE_INTERVAL_MS
      if (minInterval > 0 && now - lastDraw < minInterval) {
        raf = requestAnimationFrame(step)
        return
      }

      const dt = Math.min((now - last) / 1000, 0.08)
      last = now
      lastDraw = now

      const idleSpeed = activeFigure?.idleSpeed ?? DEFAULT_IDLE_SPEED

      phys.vel *= Math.exp(-4.5 * dt)
      const hoverBoost = phys.hovered ? 3.2 : 0
      phys.theta = (phys.theta + (idleSpeed + hoverBoost + phys.vel) * dt) % 36000

      // Slew-limited energy modulation for the steady-state soundscape (never interrupts rhythm)
      phys.rawEnergy *= Math.pow(0.04, dt)
      const targetEnergy = Math.min(1, Math.max(phys.rawEnergy, phys.vel / 55, phys.hovered ? 0.22 : 0))
      phys.dampedEnergy += (targetEnergy - phys.dampedEnergy) * (1 - Math.exp(-3.6 * dt))
      if (dirty("soundEnergy", phys.dampedEnergy, 0.015)) {
        props.sound.setEnergy(phys.dampedEnergy)
      }

      const k = 1 - Math.exp(-9.5 * dt)
      phys.px += (phys.targetPx - phys.px) * k
      phys.py += (phys.targetPy - phys.py) * k
      phys.iris += (irisTarget - phys.iris) * (1 - Math.exp(-6.2 * dt))
      phys.vernier += vernierDiff * (1 - Math.exp(-8.5 * dt))
      phys.dial += (dialTarget - phys.dial) * (1 - Math.exp(-7.5 * dt))

      applyStage()

      if (now - lastReadout > 120) {
        lastReadout = now
        updateReadout()
      }

      raf = requestAnimationFrame(step)
    }

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "mouse") aim(e, page, 0.44)
    }
    const onLeave = unaim
    if (page && answers) {
      page.addEventListener("pointermove", onMove, { passive: true })
      page.addEventListener("pointerleave", onLeave, { passive: true })
    }
    // a modal layer opening or closing anywhere marks or clears `inert` on the page around it
    const inert = () => setCovered(!!rootEl?.closest("[inert]"))
    const layers = new MutationObserver(inert)
    layers.observe(document.body, { attributes: true, attributeFilter: ["inert"], subtree: true })
    inert()

    if (activeFigure) bindFigure(activeFigure)
    startLoop()

    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)")
    const onMq = (e: MediaQueryListEvent) => setPaused(e.matches)
    mq?.addEventListener?.("change", onMq)

    return () => {
      stopLoop()
      wake = undefined
      halt = undefined
      bindFigure = undefined
      activeRig = null
      layers.disconnect()
      mq?.removeEventListener?.("change", onMq)
      if (page && answers) {
        page.removeEventListener("pointermove", onMove)
        page.removeEventListener("pointerleave", onLeave)
      }
    }
  })

  const toggleSound = () => {
    const next = !soundOn()
    setSoundOn(next)
    props.sound.setEnabled(next)
  }

  const toggleMotion = () => {
    props.sound.detent("click")
    setPaused((v) => !v)
  }

  const hover = (over: boolean) => (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return
    phys.hovered = over
    if (shouldRun()) props.sound.iris(over)
  }

  const counterText = () => `${String(props.index + 1).padStart(2, "0")}/${String(props.total).padStart(2, "0")}`

  return (
    <div
      ref={(el) => (rootEl = el)}
      class="home-mech"
      data-paused={paused() ? "true" : "false"}
      data-shape={props.figure?.shape ?? "tall"}
      onPointerEnter={answers ? hover(true) : undefined}
      onPointerLeave={answers ? hover(false) : undefined}
    >
      <Show when={props.figure} keyed fallback={<div class="home-mech-stage" />}>
        {(fig) => (
          <div class="home-mech-stage" data-dir={props.dir}>
            <HairlineFrame spec={fig.frame} ref={(el) => (reticleSvg = el)} onVernier={(el) => (vernierArc = el)}>
              {fig.ExtraHairline?.()}
            </HairlineFrame>
            <div ref={(el) => (frameEl = el)} class="home-emblem-wrap" data-dark={props.dark ? "true" : "false"}>
              {fig.Artwork()}
            </div>
          </div>
        )}
      </Show>

      {/* Subtle hairline telemetry + Web Audio sound toggle + WCAG 2.2.2 pause/play control */}
      <div class="home-mech-bar">
        <Show when={props.total > 1}>
          <button
            type="button"
            class="home-mech-index"
            aria-label={t("home.nextFigure")}
            onClick={() => props.onStep(1)}
          >
            {counterText()}
          </button>
          <span class="home-mech-sep" aria-hidden="true" />
        </Show>
        <span class="home-mech-readout" ref={(el) => (readoutEl = el)} aria-hidden="true">
          000.0° · 1.00×
        </span>
        <span class="home-mech-sep" aria-hidden="true" />
        <Tip
          label={soundOn() ? t("home.soundOff") : t("home.soundOn")}
          class="home-mech-toggle home-mech-sound"
          data-active={soundOn() ? "true" : "false"}
          onClick={toggleSound}
        >
          <Show when={soundOn()} fallback={<SoundOff aria-hidden="true" />}>
            <SoundOn aria-hidden="true" />
          </Show>
        </Tip>
        <Tip
          label={paused() ? t("home.playMotion") : t("home.pauseMotion")}
          class="home-mech-toggle"
          onClick={toggleMotion}
        >
          <Show when={paused()} fallback={<Pause aria-hidden="true" />}>
            <Play aria-hidden="true" />
          </Show>
        </Tip>
      </div>
    </div>
  )
}
