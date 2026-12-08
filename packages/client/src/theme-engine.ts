// Player Token Theme compiler & runtime applicator (#183):
// Derives full surface/ink/alpha/typography tokens from dual-polarity OKLCH seeds using `@ui-sdk/core/color`,
// injects them into `<style id="tavern-user-theme">@layer user { ... }</style>` (never `:root` inline styles),
// caches the compiled CSS + theme-color pair in localStorage for zero-flash first paint, and notifies canvas/layout caches.
import { contrastRatio, convertColor, formatColor, mixColor, parseColor, toGamut, type Color } from "@ui-sdk/core/color"
import {
  clampSeedForRole,
  resolveTypography,
  type OklchSeed,
  type ProseFont,
  type Theme,
  type ThemeConfig,
  type ThemeMode,
  type ThemePolarity,
  type ThemeRole,
} from "@effect-tavern/runtime/src/theme.ts"
import * as Atom from "./atom.ts"
import { refit } from "./shrinkwrap.ts"
import { setThemeColors } from "./theme.ts"

export const themes = Atom.make<readonly Theme[]>([]).pipe(Atom.keepAlive)

const STYLE_ID = "tavern-user-theme"
const STORAGE_KEY = "tavern-user-theme"

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const mod360 = (h: number) => ((h % 360) + 360) % 360

export const PROSE_FONT_STACK: Record<ProseFont, string> = {
  sans: "var(--font-sans)",
  serif: 'Georgia, "Iowan Old Style", "Songti SC", "Noto Serif SC", "Source Han Serif SC", serif',
}

const seedToColor = (s: OklchSeed): Color => ({
  space: "oklch",
  coords: [clamp(s.l, 0, 1), Math.max(0, s.c), mod360(s.h)],
  alpha: 1,
})

export const seedToHex = (s: OklchSeed): string => formatColor(toGamut(seedToColor(s), "srgb"), "hex").toUpperCase()

export const seedContrast = (a: OklchSeed, b: OklchSeed): number =>
  contrastRatio(toGamut(seedToColor(a), "srgb"), toGamut(seedToColor(b), "srgb"))

/** Parse any CSS color string into an OKLCH seed, optionally clamped to a role's safe physical travel bounds. */
export const parseSeedColor = (text: string, mode?: ThemeMode, role?: ThemeRole): OklchSeed | null => {
  const parsed = parseColor(text.trim())
  if (!parsed) return null
  const ok = convertColor(parsed, "oklch")
  const seed: OklchSeed = {
    l: ok.coords[0] ?? 0,
    c: ok.coords[1] ?? 0,
    h: ok.coords[2] ?? 0,
  }
  return mode && role ? clampSeedForRole(seed, mode, role) : seed
}

const srgbTriplet = (c: Color): string => {
  const s = convertColor(toGamut(c, "srgb"), "srgb")
  const r = Math.round(clamp(s.coords[0] ?? 0, 0, 1) * 255)
  const g = Math.round(clamp(s.coords[1] ?? 0, 0, 1) * 255)
  const b = Math.round(clamp(s.coords[2] ?? 0, 0, 1) * 255)
  return `${r} ${g} ${b}`
}

const hexOf = (c: Color): string => formatColor(toGamut(c, "srgb"), "hex")

/** Derive a muted ink color that never drops below the WCAG 4.5:1 floor against the reading surface (when base ink passes). */
const safeMutedInk = (ink: Color, paper: Color, targetMix: number, minRatio: number): Color => {
  const baseInk = toGamut(ink, "srgb")
  const basePaper = toGamut(paper, "srgb")
  const candidate = mixColor(baseInk, basePaper, targetMix, { space: "oklab" })
  if (contrastRatio(toGamut(candidate, "srgb"), basePaper) >= minRatio) return candidate
  if (contrastRatio(baseInk, basePaper) < minRatio) return baseInk
  let lo = 0
  let hi = targetMix
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) * 0.5
    const test = mixColor(baseInk, basePaper, mid, { space: "oklab" })
    if (contrastRatio(toGamut(test, "srgb"), basePaper) >= minRatio) lo = mid
    else hi = mid
  }
  return mixColor(baseInk, basePaper, lo, { space: "oklab" })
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
  const brand = seedToColor(pol.brand)
  const light = mode === "light"

  const shiftL = (delta: number, cScale = 1): Color => ({
    space: "oklch",
    coords: [clamp(pol.paper.l + delta, 0.03, 0.998), Math.max(0, pol.paper.c * cScale), mod360(pol.paper.h)],
    alpha: 1,
  })

  const surface0 = shiftL(light ? -0.012 : -0.055, light ? 1.05 : 0.85)
  const surface1 = paper
  const surface2 = shiftL(light ? 0.014 : 0.026, light ? 0.65 : 0.95)
  const surface3 = shiftL(light ? 0.016 : 0.048, light ? 0.5 : 0.9)
  const stackBack = shiftL(light ? -0.022 : 0.055, 0.95)
  const stackFront = shiftL(light ? 0.016 : 0.09, light ? 0.5 : 0.85)

  const ink2 = safeMutedInk(ink, surface1, light ? 0.28 : 0.34, 6)
  const ink3 = safeMutedInk(ink, surface1, light ? 0.42 : 0.46, 4.5)
  const ink2Contrast = safeMutedInk(ink, surface1, 0.16, 7)
  const ink3Contrast = safeMutedInk(ink, surface1, 0.28, 5.5)

  return {
    surface0: hexOf(surface0),
    surface1: hexOf(surface1),
    surface2: hexOf(surface2),
    surface3: hexOf(surface3),
    stackBack: hexOf(stackBack),
    stackFront: hexOf(stackFront),
    ink: hexOf(ink),
    ink2: hexOf(ink2),
    ink3: hexOf(ink3),
    ink2Contrast: hexOf(ink2Contrast),
    ink3Contrast: hexOf(ink3Contrast),
    inkRgb: srgbTriplet(ink),
    brand: hexOf(brand),
  }
}

export interface CompiledTheme {
  css: string
  themeColors: { light: string; dark: string }
}

export const compileUserTheme = (config: ThemeConfig): CompiledTheme => {
  const L = derivePolarity(config.light, "light")
  const D = derivePolarity(config.dark, "dark")
  const typo = resolveTypography(config.typography)
  const ld = (a: string, b: string) => `light-dark(${a}, ${b})`
  const alpha = (la: number, da: number) => `light-dark(rgb(${L.inkRgb} / ${la}), rgb(${D.inkRgb} / ${da}))`

  const css = [
    "@layer ui-sdk, tokens, components, utilities, card, user;",
    "@layer user {",
    "  :root {",
    `    --surface-0: ${ld(L.surface0, D.surface0)};`,
    `    --surface-1: ${ld(L.surface1, D.surface1)};`,
    `    --surface-2: ${ld(L.surface2, D.surface2)};`,
    `    --surface-3: ${ld(L.surface3, D.surface3)};`,
    `    --stack-card-back: ${ld(L.stackBack, D.stackBack)};`,
    `    --stack-card-front: ${ld(L.stackFront, D.stackFront)};`,
    `    --ink: ${ld(L.ink, D.ink)};`,
    `    --ink-2: ${ld(L.ink2, D.ink2)};`,
    `    --ink-3: ${ld(L.ink3, D.ink3)};`,
    `    --lockup-ink: ${ld(L.ink, D.ink)};`,
    `    --alpha-1: ${alpha(0.05, 0.05)};`,
    `    --alpha-2: ${alpha(0.1, 0.09)};`,
    `    --alpha-3: ${alpha(0.2, 0.18)};`,
    `    --alpha-4: ${alpha(0.35, 0.3)};`,
    `    --fill-hover: ${alpha(0.14, 0.14)};`,
    `    --brand: ${ld(L.brand, D.brand)};`,
    `    --font-prose: ${PROSE_FONT_STACK[typo.fontProse]};`,
    `    --text-prose: ${(typo.proseSize / 16).toFixed(4)}rem;`,
    `    --leading-prose: ${typo.proseLeading};`,
    "  }",
    "  @media (prefers-contrast: more) {",
    "    :root {",
    `      --line: ${alpha(0.28, 0.28)};`,
    `      --line-strong: ${alpha(0.5, 0.48)};`,
    `      --ink-2: ${ld(L.ink2Contrast, D.ink2Contrast)};`,
    `      --ink-3: ${ld(L.ink3Contrast, D.ink3Contrast)};`,
    "    }",
    "  }",
    "}",
  ].join("\n")

  return { css, themeColors: { light: L.surface1, dark: D.surface1 } }
}

let themeRev = 0
let lastAppliedCss: string | null | undefined
let lastTypoKey = ""
let previewTimer: ReturnType<typeof setTimeout> | undefined
let pendingPreview: ThemeConfig | null | undefined
let lastPreviewAt = 0
const PREVIEW_INTERVAL_MS = 64

const typoKeyOf = (config: ThemeConfig | null): string => {
  if (!config) return ""
  const t = resolveTypography(config.typography)
  return `${t.fontProse}|${t.proseSize}|${t.proseLeading}`
}

const applyNow = (config: ThemeConfig | null, persist: boolean): void => {
  if (typeof document === "undefined") return
  const nextTypoKey = typoKeyOf(config)
  const typoChanged = nextTypoKey !== lastTypoKey
  let tag = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!config) {
    if (lastAppliedCss === null && !tag) {
      if (persist) {
        try {
          localStorage.removeItem(STORAGE_KEY)
        } catch {}
      }
      return
    }
    tag?.remove()
    setThemeColors(null)
    lastAppliedCss = null
    if (persist) {
      try {
        localStorage.removeItem(STORAGE_KEY)
      } catch {}
    }
  } else {
    const compiled = compileUserTheme(config)
    if (compiled.css === lastAppliedCss && tag) {
      if (persist) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(compiled))
        } catch {}
      }
      return
    }
    if (!tag) {
      tag = document.createElement("style")
      tag.id = STYLE_ID
      document.head.appendChild(tag)
    }
    if (tag.textContent !== compiled.css) tag.textContent = compiled.css
    lastAppliedCss = compiled.css
    if (persist) {
      setThemeColors(compiled.themeColors)
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(compiled))
      } catch {}
    }
  }
  if (persist) document.documentElement.dataset["themeRev"] = String(++themeRev)
  if (typoChanged) {
    lastTypoKey = nextTypoKey
    queueMicrotask(refit)
  }
}

/** Apply a theme config live (null restores built-in defaults) and optionally persist the first-paint snapshot. */
export const applyUserTheme = (config: ThemeConfig | null, options: { persist?: boolean } = {}): void => {
  const persist = options.persist ?? true
  if (persist) {
    if (previewTimer !== undefined) {
      clearTimeout(previewTimer)
      previewTimer = undefined
      pendingPreview = undefined
    }
    applyNow(config, true)
    return
  }
  const now = typeof performance !== "undefined" ? performance.now() : Date.now()
  if (now - lastPreviewAt >= PREVIEW_INTERVAL_MS) {
    lastPreviewAt = now
    applyNow(config, false)
    return
  }
  pendingPreview = config
  if (previewTimer === undefined) {
    previewTimer = setTimeout(
      () => {
        previewTimer = undefined
        lastPreviewAt = typeof performance !== "undefined" ? performance.now() : Date.now()
        const next = pendingPreview
        pendingPreview = undefined
        if (next !== undefined) applyNow(next, false)
      },
      Math.max(16, PREVIEW_INTERVAL_MS - (now - lastPreviewAt)),
    )
  }
}

/** Sync the active default theme from the server library (clearing stale cache when none is active). */
export const syncActiveTheme = (list: readonly Theme[]): void => {
  const active = list.find((t) => t.default)
  applyUserTheme(active ? active.config : null, { persist: true })
}
