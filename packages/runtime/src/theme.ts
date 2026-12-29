// The player's appearance: one of five built-in papers, each with its day and night side as OKLCH seeds, and how prose is
// set on it. Zero runtime dependencies, so the browser client imports it without pulling Effect into the bundle; the
// wire schema is api.ts's.
export type ThemeMode = "light" | "dark"
export type ProseFont = "sans" | "serif"

export interface OklchSeed {
  /** Perceptual lightness in [0, 1]. */
  l: number
  /** Perceptual chroma in [0, 0.4]. */
  c: number
  /** Hue angle in degrees [0, 360). */
  h: number
}

export interface ThemePolarity {
  paper: OklchSeed
  ink: OklchSeed
  brand: OklchSeed
}
export type PresetPapers = Record<ThemeMode, ThemePolarity>

export const PRESET_KEYS = ["default", "parchment", "slate", "sage", "midnight"] as const
export type PresetKey = (typeof PRESET_KEYS)[number]

export interface AppearancePrefs {
  readonly preset: PresetKey
  readonly fontProse: ProseFont
  /** Prose font size in whole px. */
  readonly proseSize: number
  /** Prose line-height multiplier. */
  readonly proseLeading: number
}

export const DEFAULT_APPEARANCE: AppearancePrefs = {
  preset: "default",
  fontProse: "sans",
  proseSize: 16,
  proseLeading: 1.75,
}
export const PROSE_SIZE = { min: 14, max: 22, step: 1 } as const
export const PROSE_LEADING = { min: 1.4, max: 2.2, step: 0.05 } as const

const within = (v: number | undefined, { min, max }: { min: number; max: number }, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback

/** Preferences whole and in range: a missing or unknown field takes the default's. */
export const resolveAppearance = (p: Partial<AppearancePrefs>): AppearancePrefs => ({
  preset: PRESET_KEYS.find((k) => k === p.preset) ?? DEFAULT_APPEARANCE.preset,
  fontProse: p.fontProse === "serif" ? "serif" : "sans",
  proseSize: Math.round(within(p.proseSize, PROSE_SIZE, DEFAULT_APPEARANCE.proseSize)),
  // two decimals: a slider's steps of 0.05 accumulate float noise
  proseLeading: Math.round(within(p.proseLeading, PROSE_LEADING, DEFAULT_APPEARANCE.proseLeading) * 100) / 100,
})

export const isDefaultAppearance = (p: AppearancePrefs): boolean =>
  p.preset === DEFAULT_APPEARANCE.preset &&
  p.fontProse === DEFAULT_APPEARANCE.fontProse &&
  p.proseSize === DEFAULT_APPEARANCE.proseSize &&
  p.proseLeading === DEFAULT_APPEARANCE.proseLeading

export const BUILTIN_THEMES: Record<PresetKey, PresetPapers> = {
  default: {
    light: {
      paper: { l: 0.986, c: 0.003, h: 95 },
      ink: { l: 0.195, c: 0, h: 0 },
      brand: { l: 0.554, c: 0.15, h: 39 },
    },
    dark: {
      paper: { l: 0.195, c: 0, h: 0 },
      ink: { l: 0.968, c: 0, h: 0 },
      brand: { l: 0.7, c: 0.145, h: 42 },
    },
  },
  parchment: {
    light: {
      paper: { l: 0.955, c: 0.022, h: 86 },
      ink: { l: 0.23, c: 0.018, h: 55 },
      brand: { l: 0.52, c: 0.16, h: 32 },
    },
    dark: {
      paper: { l: 0.205, c: 0.014, h: 65 },
      ink: { l: 0.93, c: 0.018, h: 84 },
      brand: { l: 0.72, c: 0.14, h: 48 },
    },
  },
  slate: {
    light: {
      paper: { l: 0.965, c: 0.011, h: 235 },
      ink: { l: 0.22, c: 0.018, h: 245 },
      brand: { l: 0.52, c: 0.13, h: 218 },
    },
    dark: {
      paper: { l: 0.185, c: 0.016, h: 248 },
      ink: { l: 0.935, c: 0.01, h: 235 },
      brand: { l: 0.71, c: 0.125, h: 210 },
    },
  },
  sage: {
    light: {
      paper: { l: 0.962, c: 0.014, h: 145 },
      ink: { l: 0.22, c: 0.016, h: 155 },
      brand: { l: 0.51, c: 0.12, h: 152 },
    },
    dark: {
      paper: { l: 0.185, c: 0.013, h: 162 },
      ink: { l: 0.935, c: 0.012, h: 142 },
      brand: { l: 0.71, c: 0.12, h: 154 },
    },
  },
  midnight: {
    light: {
      paper: { l: 0.975, c: 0.008, h: 265 },
      ink: { l: 0.2, c: 0.025, h: 268 },
      brand: { l: 0.54, c: 0.16, h: 278 },
    },
    dark: {
      paper: { l: 0.165, c: 0.028, h: 264 },
      ink: { l: 0.94, c: 0.012, h: 255 },
      brand: { l: 0.73, c: 0.135, h: 55 },
    },
  },
}

/** Squared distance in OKLab, where equal steps look equal. */
const apart = (a: OklchSeed, b: OklchSeed): number => {
  const [x, y] = [a, b].map((s) => {
    const h = (s.h * Math.PI) / 180
    return [s.l, s.c * Math.cos(h), s.c * Math.sin(h)]
  })
  return x.reduce((sum, v, i) => sum + (v - y[i]) ** 2, 0)
}

/** The built-in whose papers look closest to these, day and night together; with neither given, the default. */
export const nearestPresetKey = (light?: OklchSeed, dark?: OklchSeed): PresetKey => {
  const from = (k: PresetKey) =>
    (light ? apart(light, BUILTIN_THEMES[k].light.paper) : 0) + (dark ? apart(dark, BUILTIN_THEMES[k].dark.paper) : 0)
  return PRESET_KEYS.reduce((best, k) => (from(k) < from(best) ? k : best))
}
