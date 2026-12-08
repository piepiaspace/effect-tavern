// `@ui-sdk/core` headless primitive definition for SHUTTER-02 Classic Radial (#183).
import { definePrimitive } from "@ui-sdk/core"
import { createParts } from "@ui-sdk/solid/primitive"
import {
  clampSeedForRole,
  THEME_CHROMA_MAX,
  THEME_L_RANGE,
  type OklchSeed,
  type ThemeMode,
  type ThemeRole,
} from "@effect-tavern/runtime/src/theme.ts"
import { clamp, mod } from "./shutter-geometry.ts"

export type ShutterPrimitiveOptions = {
  l: number
  c: number
  h: number
  mode: ThemeMode
  role: ThemeRole
  onChange?: (next: OklchSeed) => void
  onCommit?: (next: OklchSeed) => void
}

type Axis = "hue" | "lightness" | "chroma"

const shutterPrimitive = definePrimitive({
  name: "shutter-picker",
  options: {
    l: "number",
    c: "number",
    h: "number",
    mode: "string",
    role: "string",
    onChange: "callback",
    onCommit: "callback",
  },
  state: (o: ShutterPrimitiveOptions) => ({ l: o.l, c: o.c, h: o.h, mode: o.mode, role: o.role }),
  sync: (o: ShutterPrimitiveOptions) => ({ l: o.l, c: o.c, h: o.h, mode: o.mode, role: o.role }),
  api: (ctx) => {
    const setSeed = (patch: Partial<OklchSeed>, commit = true) => {
      const o = ctx.options()
      const next = clampSeedForRole({ l: o.l, c: o.c, h: o.h, ...patch }, o.mode, o.role)
      o.onChange?.(next)
      if (commit) o.onCommit?.(next)
    }
    return {
      setHue: (h: number) => setSeed({ h }),
      setLightness: (l: number) => setSeed({ l }),
      setChroma: (c: number) => setSeed({ c }),
      keydown(axis: Axis, e: KeyboardEvent) {
        const o = ctx.options()
        const step = e.shiftKey ? 10 : 1
        const [lLo, lHi] = THEME_L_RANGE[o.mode][o.role]
        const cMax = THEME_CHROMA_MAX[o.role]
        const inc = e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "]"
        const dec = e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "["
        if (!inc && !dec) return
        const dir = inc ? 1 : -1
        if (axis === "hue") setSeed({ h: mod(o.h + dir * step * 4, 360) })
        else if (axis === "lightness") setSeed({ l: o.l + (lHi - lLo) * 0.025 * step * dir })
        else setSeed({ c: o.c + cMax * 0.04 * step * dir })
        e.preventDefault()
      },
    }
  },
  slots: (slot) => ({
    root: slot({
      role: "group",
      attrs: (s) => ({
        "data-role": s.role,
        "data-mode": s.mode,
      }),
    }),
    hue: slot({
      role: "slider",
      focus: "tab-stop",
      keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"],
      attrs: (s) => ({
        tabindex: "0",
        "aria-valuemin": "0",
        "aria-valuemax": "360",
        "aria-valuenow": String(Math.round(mod(s.h, 360))),
        "aria-valuetext": `${Math.round(mod(s.h, 360))}°`,
        "data-swipe": "own",
      }),
      on: { keydown: (e, { api }) => api.keydown("hue", e) },
    }),
    lightness: slot({
      role: "slider",
      focus: "tab-stop",
      keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"],
      attrs: (s) => {
        const [lo, hi] = THEME_L_RANGE[s.mode][s.role]
        return {
          tabindex: "0",
          "aria-valuemin": String(Math.round(lo * 100)),
          "aria-valuemax": String(Math.round(hi * 100)),
          "aria-valuenow": String(Math.round(s.l * 100)),
          "aria-valuetext": `L ${Math.round(s.l * 100)}%`,
          "data-swipe": "own",
        }
      },
      on: { keydown: (e, { api }) => api.keydown("lightness", e) },
    }),
    chroma: slot({
      role: "slider",
      focus: "tab-stop",
      keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "[", "]"],
      attrs: (s) => ({
        tabindex: "0",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(Math.round(clamp(s.c / THEME_CHROMA_MAX[s.role], 0, 1) * 100)),
        "aria-valuetext": `C ${s.c.toFixed(3)}`,
        "data-swipe": "own",
      }),
      on: { keydown: (e, { api }) => api.keydown("chroma", e) },
    }),
  }),
  agent: { actions: ["setHue", "setLightness", "setChroma"] },
})

const parts = createParts(shutterPrimitive, { root: "div", hue: "g", lightness: "g", chroma: "g" })
export const ShutterRoot = parts.Root
export const ShutterHue = parts.Hue
export const ShutterLightness = parts.Lightness
export const ShutterChroma = parts.Chroma
