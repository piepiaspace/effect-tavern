// SHUTTER-02 Classic Radial optical color picker (#183) on `@ui-sdk/core` `bindDrag` + `shutterPrimitive`.
import { bindDrag } from "@ui-sdk/core"
import {
  clampSeedForRole,
  THEME_CHROMA_MAX,
  THEME_L_RANGE,
  type OklchSeed,
  type ThemeMode,
  type ThemeRole,
} from "@effect-tavern/runtime/src/theme.ts"
import { createEffect, onSettled, untrack } from "solid-js"
import { active } from "./host.ts"
import { t } from "./i18n.ts"
import { ShutterDial, ShutterThumb, type BladeRef } from "./shutter-dial.tsx"
import {
  ANG_C_MAX,
  ANG_C_MIN,
  ANG_L_CLOSED,
  ANG_L_OPEN,
  BLADE_COUNT,
  BLADE_STEP_DEG,
  clamp,
  computeIrisFrame,
  DT,
  mod,
  polar,
  RAIL_R,
  shortestDelta,
} from "./shutter-geometry.ts"
import { ShutterChroma, ShutterHue, ShutterLightness, ShutterRoot } from "./shutter-primitive.ts"
import { seedToHex } from "./theme-engine.ts"

const reducedMotion = () =>
  typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)

export const ShutterPicker = (props: {
  seed: OklchSeed
  mode: ThemeMode
  role: ThemeRole
  onChange: (next: OklchSeed) => void
  onCommit: (next: OklchSeed) => void
}) => {
  let svgEl: SVGSVGElement | undefined
  let wheelEl: SVGGElement | undefined
  let lightLeverEl: SVGGElement | undefined
  let chromaLeverEl: SVGGElement | undefined
  let irisGroupEl: SVGGElement | undefined

  const bladeRefs: BladeRef[] = Array.from({ length: BLADE_COUNT }, () => ({
    g: undefined,
    body: undefined,
    chamfer: undefined,
    edge: undefined,
    pin: undefined,
  }))

  const lToIrisT = (l: number, mode = props.mode, role = props.role) => {
    const [lo, hi] = THEME_L_RANGE[mode][role]
    return clamp((hi - l) / (hi - lo), 0, 1)
  }
  const irisTToL = (t: number) => {
    const [lo, hi] = THEME_L_RANGE[props.mode][props.role]
    return hi - clamp(t, 0, 1) * (hi - lo)
  }
  const cToChromaT = (c: number, role = props.role) => clamp(c / THEME_CHROMA_MAX[role], 0, 1)
  const chromaTToC = (t: number) => clamp(t, 0, 1) * THEME_CHROMA_MAX[props.role]

  type AxisMode = "free" | "held" | "user" | "sync"
  const wheel = { angle: 0, omega: 0, mode: "free" as AxisMode, target: 0, coasting: false }
  const iris = { t: 0, vel: 0, mode: "free" as AxisMode, target: 0 }
  const chroma = { t: 0, vel: 0, mode: "free" as AxisMode, target: 0 }
  let mounted = false

  let raf = 0
  let lastTs = 0
  let accum = 0
  let draggingAny = false
  const stops: (() => void)[] = []

  let lastW = Number.NaN
  let lastI = Number.NaN
  let lastC = Number.NaN

  const paintGeometry = (wDeg: number, iT: number, cT: number) => {
    if (wDeg !== lastW) {
      lastW = wDeg
      wheelEl?.setAttribute("transform", `rotate(${wDeg.toFixed(2)})`)
    }
    if (iT !== lastI) {
      lastI = iT
      const f = computeIrisFrame(iT)
      for (let i = 0; i < BLADE_COUNT; i++) {
        const b = bladeRefs[i]
        b.g?.setAttribute("transform", `rotate(${(f.rotOffset + i * BLADE_STEP_DEG).toFixed(2)})`)
        b.body?.setAttribute("d", f.bodyD)
        b.edge?.setAttribute("d", f.edgeD)
        b.chamfer?.setAttribute("d", f.chamferD)
        b.pin?.setAttribute("cx", f.pinX)
        b.pin?.setAttribute("cy", f.pinY)
      }
      const lAng = ANG_L_OPEN + (ANG_L_CLOSED - ANG_L_OPEN) * clamp(iT, 0, 1)
      const [lx, ly] = polar(RAIL_R, lAng)
      lightLeverEl?.setAttribute(
        "transform",
        `translate(${lx.toFixed(2)} ${ly.toFixed(2)}) rotate(${(lAng - 90).toFixed(2)})`,
      )
    }
    if (cT !== lastC) {
      lastC = cT
      const cAng = ANG_C_MIN + (ANG_C_MAX - ANG_C_MIN) * clamp(cT, 0, 1)
      const [cx, cy] = polar(RAIL_R, cAng)
      chromaLeverEl?.setAttribute(
        "transform",
        `translate(${cx.toFixed(2)} ${cy.toFixed(2)}) rotate(${(cAng + 90).toFixed(2)})`,
      )
    }
  }

  const stepSpring = (p: typeof iris, h: number) => {
    if (p.mode !== "free") {
      const k = p.mode === "held" ? 1400 : 260
      const d = p.mode === "held" ? 72 : 28
      const err = p.target - p.t
      p.vel += (k * err - d * p.vel) * h
      p.t = clamp(p.t + p.vel * h, 0, 1)
      if (p.mode !== "held" && Math.abs(err) < 0.001 && Math.abs(p.vel) < 0.01) {
        p.t = p.target
        p.vel = 0
        p.mode = "free"
      }
    } else {
      p.vel = 0
    }
  }

  const runFrame = (ts: number) => {
    raf = 0
    if (!untrack(active) || document.hidden) {
      lastTs = 0
      return
    }
    if (!lastTs) lastTs = ts
    accum += clamp((ts - lastTs) / 1000, 0, 1 / 30)
    lastTs = ts
    const userWheel = wheel.mode === "held" || wheel.mode === "user" || wheel.coasting
    const userIris = iris.mode === "held" || iris.mode === "user"
    const userChroma = chroma.mode === "held" || chroma.mode === "user"
    while (accum >= DT) {
      if (wheel.mode === "free") {
        wheel.omega *= Math.exp(-3.4 * DT)
        const dry = 24 * DT
        if (Math.abs(wheel.omega) <= dry) wheel.omega = 0
        else wheel.omega -= Math.sign(wheel.omega) * dry
        wheel.angle += wheel.omega * DT
      } else {
        const k = wheel.mode === "held" ? 1600 : 280
        const d = wheel.mode === "held" ? 76 : 30
        const err = shortestDelta(wheel.angle, wheel.target)
        wheel.omega += (k * err - d * wheel.omega) * DT
        wheel.angle += wheel.omega * DT
        if (wheel.mode !== "held" && Math.abs(err) < 0.08 && Math.abs(wheel.omega) < 1.2) {
          wheel.angle = wheel.target
          wheel.omega = 0
          wheel.mode = "free"
        }
      }
      stepSpring(iris, DT)
      stepSpring(chroma, DT)
      accum -= DT
    }

    let emit = false
    const next: OklchSeed = { ...props.seed }
    if (userWheel) {
      next.h = mod(-wheel.angle, 360)
      if (wheel.coasting && Math.abs(wheel.omega) <= 0.2) wheel.coasting = false
      emit = true
    }
    if (userIris) {
      next.l = irisTToL(iris.t)
      emit = true
    }
    if (userChroma) {
      next.c = chromaTToC(chroma.t)
      emit = true
    }

    paintGeometry(wheel.angle, iris.t, chroma.t)
    if (emit) props.onChange(clampSeedForRole(next, props.mode, props.role))

    const running =
      wheel.mode !== "free" || Math.abs(wheel.omega) > 0.2 || iris.mode !== "free" || chroma.mode !== "free"
    if (running) {
      raf = requestAnimationFrame(runFrame)
    } else {
      lastTs = 0
      if (emit && !draggingAny) props.onCommit(clampSeedForRole(next, props.mode, props.role))
    }
  }

  const wake = () => {
    if (!raf && untrack(active) && !document.hidden) {
      lastTs = 0
      raf = requestAnimationFrame(runFrame)
    }
  }

  createEffect(
    () => ({ l: props.seed.l, c: props.seed.c, h: props.seed.h, mode: props.mode, role: props.role }),
    (v) => {
      if (draggingAny) return
      const targetW = -v.h
      const targetI = lToIrisT(v.l, v.mode, v.role)
      const targetC = cToChromaT(v.c, v.role)
      if (!mounted || reducedMotion() || !irisGroupEl) {
        mounted = true
        wheel.angle = wheel.target = targetW
        wheel.omega = 0
        wheel.mode = "free"
        wheel.coasting = false
        iris.t = iris.target = targetI
        iris.vel = 0
        iris.mode = "free"
        chroma.t = chroma.target = targetC
        chroma.vel = 0
        chroma.mode = "free"
        paintGeometry(wheel.angle, iris.t, chroma.t)
        return
      }
      wheel.coasting = false
      if (wheel.mode === "user") {
        wheel.mode = "free"
        wheel.omega = 0
      }
      if (iris.mode === "user") iris.mode = "free"
      if (chroma.mode === "user") chroma.mode = "free"
      if (Math.abs(shortestDelta(wheel.angle, targetW)) > 0.2) {
        wheel.mode = "sync"
        wheel.target = targetW
      }
      if (Math.abs(iris.t - targetI) > 0.002) {
        iris.mode = "sync"
        iris.target = targetI
      }
      if (Math.abs(chroma.t - targetC) > 0.002) {
        chroma.mode = "sync"
        chroma.target = targetC
      }
      wake()
    },
  )

  onSettled(() => {
    paintGeometry(wheel.angle, iris.t, chroma.t)
    const onTouchMove = (e: TouchEvent) => {
      if (draggingAny) e.preventDefault()
    }
    svgEl?.addEventListener("touchmove", onTouchMove, { passive: false })
    return () => {
      svgEl?.removeEventListener("touchmove", onTouchMove)
      cancelAnimationFrame(raf)
      for (const s of stops) s()
    }
  })

  const pointerAngle = (clientX: number, clientY: number) => {
    const r = svgEl!.getBoundingClientRect()
    return (Math.atan2(clientY - (r.top + r.height / 2), clientX - (r.left + r.width / 2)) * 180) / Math.PI
  }

  const onWheelDown = (e: PointerEvent) => {
    if (e.button !== 0 || !wheelEl) return
    e.preventDefault()
    const snapshot = { ...props.seed }
    let lastAng = pointerAngle(e.clientX, e.clientY)
    let samples = [{ t: performance.now(), a: wheel.angle }]
    draggingAny = true
    wheel.mode = "held"
    wheel.target = wheel.angle
    wheel.omega = 0
    stops.push(
      bindDrag(wheelEl as unknown as HTMLElement, e, {
        threshold: 0,
        cancelOnEscape: true,
        onMove: (at) => {
          const a = pointerAngle(at.x, at.y)
          wheel.target += shortestDelta(lastAng, a)
          lastAng = a
          if (reducedMotion()) {
            wheel.angle = wheel.target
            paintGeometry(wheel.angle, iris.t, chroma.t)
            props.onChange(clampSeedForRole({ ...props.seed, h: mod(-wheel.angle, 360) }, props.mode, props.role))
          } else {
            const now = performance.now()
            samples.push({ t: now, a: wheel.target })
            samples = samples.filter((s) => now - s.t <= 80)
            wake()
          }
        },
        onEnd: (_end, canceled) => {
          draggingAny = false
          if (canceled) {
            wheel.mode = "free"
            wheel.omega = 0
            props.onChange(snapshot)
            return
          }
          if (reducedMotion()) {
            wheel.mode = "free"
            props.onCommit(clampSeedForRole({ ...props.seed, h: mod(-wheel.angle, 360) }, props.mode, props.role))
            return
          }
          const now = performance.now()
          const recent = samples.filter((s) => now - s.t <= 80)
          let vel = 0
          if (recent.length >= 2) {
            const dt = (recent[recent.length - 1].t - recent[0].t) / 1000
            if (dt > 0.004) vel = clamp((recent[recent.length - 1].a - recent[0].a) / dt, -900, 900)
          }
          wheel.mode = "free"
          wheel.omega = vel
          if (Math.abs(vel) <= 0.2) {
            wheel.coasting = false
            props.onCommit(clampSeedForRole({ ...props.seed, h: mod(-wheel.angle, 360) }, props.mode, props.role))
          } else {
            wheel.coasting = true
            wake()
          }
        },
      }),
    )
  }

  const startArcDrag = (e: PointerEvent, kind: "light" | "chroma") => {
    if (e.button !== 0 || !svgEl) return
    e.preventDefault()
    const snapshot = { ...props.seed }
    draggingAny = true
    const aim = (x: number, y: number) => {
      let ang = pointerAngle(x, y)
      if (kind === "light") {
        const t = clamp((ang - ANG_L_OPEN) / (ANG_L_CLOSED - ANG_L_OPEN), 0, 1)
        if (reducedMotion()) {
          iris.t = iris.target = t
          paintGeometry(wheel.angle, iris.t, chroma.t)
          props.onChange(clampSeedForRole({ ...props.seed, l: irisTToL(t) }, props.mode, props.role))
        } else {
          iris.mode = "held"
          iris.target = t
          wake()
        }
      } else {
        if (ang > 90) ang -= 360
        let t = clamp((ang - ANG_C_MIN) / (ANG_C_MAX - ANG_C_MIN), 0, 1)
        if (t < 0.045) t = 0
        if (reducedMotion()) {
          chroma.t = chroma.target = t
          paintGeometry(wheel.angle, iris.t, chroma.t)
          props.onChange(clampSeedForRole({ ...props.seed, c: chromaTToC(t) }, props.mode, props.role))
        } else {
          chroma.mode = "held"
          chroma.target = t
          wake()
        }
      }
    }
    aim(e.clientX, e.clientY)
    stops.push(
      bindDrag(e.currentTarget as unknown as HTMLElement, e, {
        threshold: 0,
        cancelOnEscape: true,
        onMove: (at) => aim(at.x, at.y),
        onEnd: (_end, canceled) => {
          draggingAny = false
          if (canceled) {
            iris.mode = "free"
            chroma.mode = "free"
            props.onChange(snapshot)
            return
          }
          const p = kind === "light" ? iris : chroma
          p.mode = reducedMotion() ? "free" : "user"
          if (reducedMotion()) props.onCommit(props.seed)
          else wake()
        },
      }),
    )
  }

  const pickPort = (e: PointerEvent, hue: number) => {
    e.stopPropagation()
    const next = clampSeedForRole({ ...props.seed, h: hue }, props.mode, props.role)
    props.onChange(next)
    props.onCommit(next)
    if (!reducedMotion()) {
      wheel.mode = "sync"
      wheel.coasting = false
      wheel.target = -hue
      wheel.omega = 0
      wake()
    }
  }

  return (
    <ShutterRoot
      l={props.seed.l}
      c={props.seed.c}
      h={props.seed.h}
      mode={props.mode}
      role={props.role}
      onChange={props.onChange}
      onCommit={props.onCommit}
      aria-label={t("appearance.shutterLabel")}
      class="shutter-wrap"
    >
      <ShutterDial
        seed={props.seed}
        mode={props.mode}
        role={props.role}
        bladeRefs={bladeRefs}
        svgRef={(el) => (svgEl = el)}
        irisRef={(el) => (irisGroupEl = el)}
        onPickPort={pickPort}
        onArcDown={startArcDrag}
        renderHue={(body) => (
          <ShutterHue ref={wheelEl} class="shutter-wheel" aria-label={t("appearance.hue")} onPointerDown={onWheelDown}>
            {body}
          </ShutterHue>
        )}
        renderLightThumb={() => (
          <ShutterLightness
            ref={lightLeverEl}
            class="shutter-lever"
            aria-label={t("appearance.lightness")}
            onPointerDown={(e) => startArcDrag(e, "light")}
          >
            <ShutterThumb stroke="var(--brand)" centerStroke="var(--brand)" />
          </ShutterLightness>
        )}
        renderChromaThumb={() => (
          <ShutterChroma
            ref={chromaLeverEl}
            class="shutter-lever"
            aria-label={t("appearance.chroma")}
            onPointerDown={(e) => startArcDrag(e, "chroma")}
          >
            <ShutterThumb stroke="var(--ink)" centerStroke={seedToHex(props.seed)} />
          </ShutterChroma>
        )}
      />
    </ShutterRoot>
  )
}
