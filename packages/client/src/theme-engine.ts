// The player's appearance on the page: a built-in paper's OKLCH seeds become the surface, ink, alpha and brand tokens
// (`@ui-sdk/core/color`) and its reading typography the prose tokens, written to
// `<style id="tavern-user-theme">@layer user { ... }</style>` only where they differ from tokens.css. The compiled sheet
// and the browser bars' colors stay in localStorage, under the name index.html and theme.ts read before the first paint.
import { contrastRatio, convertColor, formatColor, mixColor, toGamut, type Color } from "@ui-sdk/core/color"
import {
  type AppearancePrefs,
  BUILTIN_THEMES,
  DEFAULT_APPEARANCE,
  isDefaultAppearance,
  type OklchSeed,
  type ProseFont,
  resolveAppearance,
  type ThemeMode,
  type ThemePolarity,
} from "@effect-tavern/runtime/src/theme.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { refit } from "./shrinkwrap.ts"
import { setThemeColors } from "./theme.ts"

const STYLE_ID = "tavern-user-theme"
const STORAGE_KEY = "tavern-user-theme"

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const mod360 = (h: number) => ((h % 360) + 360) % 360

export const PROSE_FONT_STACK: Record<ProseFont, string> = {
  sans: "var(--font-sans)",
  serif: 'Georgia, "Iowan Old Style", "Songti SC", "Noto Serif SC", "Source Han Serif SC", serif',
}
/** A prose size in rem, so it still follows the root size the reader set in the browser. */
export const proseRem = (px: number): string => `${px / 16}rem`

const seedToColor = (s: OklchSeed): Color => ({
  space: "oklch",
  coords: [clamp(s.l, 0, 1), Math.max(0, s.c), mod360(s.h)],
  alpha: 1,
})

const srgbTriplet = (c: Color): string => {
  const s = convertColor(toGamut(c, "srgb"), "srgb")
  const r = Math.round(clamp(s.coords[0] ?? 0, 0, 1) * 255)
  const g = Math.round(clamp(s.coords[1] ?? 0, 0, 1) * 255)
  const b = Math.round(clamp(s.coords[2] ?? 0, 0, 1) * 255)
  return `${r} ${g} ${b}`
}

const hexOf = (c: Color): string => formatColor(toGamut(c, "srgb"), "hex")

/** The ink thinned toward the paper by `targetMix`, or by as much as keeps `minRatio` on `hardest`, the surface it reads
 *  worst on. */
const mutedInk = (ink: Color, paper: Color, hardest: Color, targetMix: number, minRatio: number): Color => {
  const [baseInk, basePaper, on] = [ink, paper, hardest].map((c) => toGamut(c, "srgb"))
  const at = (mix: number) => toGamut(mixColor(baseInk, basePaper, mix, { space: "oklab" }), "srgb")
  if (contrastRatio(at(targetMix), on) >= minRatio) return at(targetMix)
  let lo = 0
  let hi = targetMix
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) * 0.5
    if (contrastRatio(at(mid), on) >= minRatio) lo = mid
    else hi = mid
  }
  return at(lo)
}

export interface DerivedPolarity {
  surface0: string
  surface1: string
  surface2: string
  surface3: string
  stackBack: string
  stackFront: string
  ink: string
  ink2: string
  ink3: string
  ink2Contrast: string
  ink3Contrast: string
  inkRgb: string
  brand: string
}

export const derivePolarity = (pol: ThemePolarity, mode: ThemeMode): DerivedPolarity => {
  const paper = seedToColor(pol.paper)
  const ink = seedToColor(pol.ink)
  const light = mode === "light"

  const shiftL = (delta: number, cScale = 1): Color => ({
    space: "oklch",
    coords: [clamp(pol.paper.l + delta, 0.03, 0.998), Math.max(0, pol.paper.c * cScale), mod360(pol.paper.h)],
    alpha: 1,
  })

  const surface0 = shiftL(light ? -0.012 : -0.055, light ? 1.05 : 0.85)
  const surface2 = shiftL(light ? 0.014 : 0.026, light ? 0.65 : 0.95)
  const surface3 = shiftL(light ? 0.016 : 0.048, light ? 0.5 : 0.9)
  const stackBack = shiftL(light ? -0.022 : 0.055, 0.95)
  const stackFront = shiftL(light ? 0.016 : 0.09, light ? 0.5 : 0.85)

  const muted = (mix: number, ratio: number) => hexOf(mutedInk(ink, paper, light ? surface0 : surface3, mix, ratio))

  return {
    surface0: hexOf(surface0),
    surface1: hexOf(paper),
    surface2: hexOf(surface2),
    surface3: hexOf(surface3),
    stackBack: hexOf(stackBack),
    stackFront: hexOf(stackFront),
    ink: hexOf(ink),
    ink2: muted(light ? 0.28 : 0.34, 6),
    ink3: muted(light ? 0.42 : 0.46, 4.55), // the floor is 4.5; rounding to a hex takes a little back
    ink2Contrast: muted(0.16, 7),
    ink3Contrast: muted(0.28, 5.5),
    inkRgb: srgbTriplet(ink),
    brand: hexOf(seedToColor(pol.brand)),
  }
}

export interface CompiledAppearance {
  css: string
  /** The browser bars' pair; null on the default paper, which index.html already names. */
  themeColors: { light: string; dark: string } | null
}

/** The sheet for these preferences; null for the default ones, which are tokens.css as it stands. */
export const compileAppearance = (prefs: AppearancePrefs): CompiledAppearance | null => {
  if (isDefaultAppearance(prefs)) return null
  const root: string[] = []
  const contrast: string[] = []
  let themeColors: CompiledAppearance["themeColors"] = null
  if (prefs.preset !== DEFAULT_APPEARANCE.preset) {
    const { light, dark } = BUILTIN_THEMES[prefs.preset]
    const L = derivePolarity(light, "light")
    const D = derivePolarity(dark, "dark")
    const ld = (k: keyof DerivedPolarity) => `light-dark(${L[k]}, ${D[k]})`
    const alpha = (la: number, da: number) => `light-dark(rgb(${L.inkRgb} / ${la}), rgb(${D.inkRgb} / ${da}))`
    root.push(
      `--surface-0: ${ld("surface0")};`,
      `--surface-1: ${ld("surface1")};`,
      `--surface-2: ${ld("surface2")};`,
      `--surface-3: ${ld("surface3")};`,
      `--stack-card-back: ${ld("stackBack")};`,
      `--stack-card-front: ${ld("stackFront")};`,
      `--ink: ${ld("ink")};`,
      `--ink-2: ${ld("ink2")};`,
      `--ink-3: ${ld("ink3")};`,
      `--lockup-ink: ${ld("ink")};`,
      `--alpha-1: ${alpha(0.05, 0.05)};`,
      `--alpha-2: ${alpha(0.1, 0.09)};`,
      `--alpha-3: ${alpha(0.2, 0.18)};`,
      `--alpha-4: ${alpha(0.35, 0.3)};`,
      `--fill-hover: ${alpha(0.14, 0.14)};`,
      `--brand: ${ld("brand")};`,
    )
    contrast.push(
      `--line: ${alpha(0.28, 0.28)};`,
      `--line-strong: ${alpha(0.5, 0.48)};`,
      `--ink-2: ${ld("ink2Contrast")};`,
      `--ink-3: ${ld("ink3Contrast")};`,
    )
    themeColors = { light: L.surface1, dark: D.surface1 }
  }
  if (prefs.fontProse !== DEFAULT_APPEARANCE.fontProse) root.push(`--font-prose: ${PROSE_FONT_STACK[prefs.fontProse]};`)
  if (prefs.proseSize !== DEFAULT_APPEARANCE.proseSize) root.push(`--text-prose: ${proseRem(prefs.proseSize)};`)
  if (prefs.proseLeading !== DEFAULT_APPEARANCE.proseLeading) root.push(`--leading-prose: ${prefs.proseLeading};`)
  const css = [
    "@layer ui-sdk, tokens, components, utilities, card, user;",
    "@layer user {",
    "  :root {",
    ...root.map((line) => `    ${line}`),
    "  }",
    ...(contrast.length
      ? [
          "  @media (prefers-contrast: more) {",
          "    :root {",
          ...contrast.map((line) => `      ${line}`),
          "    }",
          "  }",
        ]
      : []),
    "}",
  ].join("\n")
  return { css, themeColors }
}

const cached = (): AppearancePrefs => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return resolveAppearance((raw && (JSON.parse(raw) as { prefs?: Partial<AppearancePrefs> }).prefs) || {})
  } catch {
    return DEFAULT_APPEARANCE
  }
}
/** The preferences in force: until the server answers, the last ones this browser applied. */
export const appearance = Atom.make<AppearancePrefs>(cached()).pipe(Atom.keepAlive)

let rev = 0
/** Puts preferences in force on this page and keeps them for the next first paint. */
export const applyAppearance = (prefs: AppearancePrefs): void => {
  const was = registry.get(appearance)
  registry.set(appearance, prefs)
  if (typeof document === "undefined") return
  const compiled = compileAppearance(prefs)
  try {
    if (compiled) localStorage.setItem(STORAGE_KEY, JSON.stringify({ prefs, ...compiled }))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // a browser without storage paints the default first, and these once the server answers
  }
  const tag = document.getElementById(STYLE_ID)
  if ((tag?.textContent ?? "") === (compiled?.css ?? "")) return
  if (!compiled) tag?.remove()
  else if (tag) tag.textContent = compiled.css
  else {
    const made = document.createElement("style")
    made.id = STYLE_ID
    made.textContent = compiled.css
    document.head.appendChild(made)
  }
  setThemeColors(compiled?.themeColors ?? null)
  document.documentElement.dataset["themeRev"] = String(++rev) // the lightbox redraws its canvas on it
  if (was.fontProse !== prefs.fontProse || was.proseSize !== prefs.proseSize || was.proseLeading !== prefs.proseLeading)
    queueMicrotask(refit)
}
