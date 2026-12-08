// Player token theme model (#183): dual-polarity OKLCH seeds + reading typography, zero runtime dependencies so the
// browser client imports it directly without pulling Effect into the bundle.
import type { ThemeId } from "./ids.ts"

export type ThemeMode = "light" | "dark"
export type ThemeRole = "paper" | "ink" | "brand"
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

export interface ThemeTypography {
  fontProse: ProseFont
  /** Prose font size in px (14..22, default 16). */
  proseSize: number
  /** Prose line-height multiplier (1.4..2.2, default 1.75). */
  proseLeading: number
}

export interface ThemeConfig {
  light: ThemePolarity
  dark: ThemePolarity
  typography?: Partial<ThemeTypography>
}

export interface Theme {
  id: ThemeId
  name: string
  config: ThemeConfig
  /** True on the install's active default theme, omitted otherwise. */
  default?: boolean
}

export const DEFAULT_TYPOGRAPHY: ThemeTypography = {
  fontProse: "sans",
  proseSize: 16,
  proseLeading: 1.75,
}

/** Safe physical travel limits per role so Paper & Ink never drift into unreadable neon and manual input matches levers. */
export const THEME_CHROMA_MAX: Record<ThemeRole, number> = {
  paper: 0.075,
  ink: 0.09,
  brand: 0.26,
}

export const THEME_L_RANGE: Record<ThemeMode, Record<ThemeRole, readonly [number, number]>> = {
  light: {
    paper: [0.84, 0.995],
    ink: [0.08, 0.52],
    brand: [0.28, 0.78],
  },
  dark: {
    paper: [0.09, 0.34],
    ink: [0.68, 0.99],
    brand: [0.42, 0.88],
  },
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const mod360 = (h: number) => ((h % 360) + 360) % 360

export const clampSeedForRole = (seed: OklchSeed, mode: ThemeMode, role: ThemeRole): OklchSeed => {
  const [lo, hi] = THEME_L_RANGE[mode][role]
  return {
    l: clamp(seed.l, lo, hi),
    c: clamp(seed.c, 0, THEME_CHROMA_MAX[role]),
    h: mod360(seed.h),
  }
}

export const resolveTypography = (t?: Partial<ThemeTypography>): ThemeTypography => ({
  fontProse: t?.fontProse === "serif" ? "serif" : DEFAULT_TYPOGRAPHY.fontProse,
  proseSize:
    typeof t?.proseSize === "number" && Number.isFinite(t.proseSize)
      ? clamp(t.proseSize, 14, 22)
      : DEFAULT_TYPOGRAPHY.proseSize,
  proseLeading:
    typeof t?.proseLeading === "number" && Number.isFinite(t.proseLeading)
      ? clamp(t.proseLeading, 1.4, 2.2)
      : DEFAULT_TYPOGRAPHY.proseLeading,
})

export interface BuiltinTheme {
  readonly id: string
  readonly key: "default" | "parchment" | "slate" | "sage" | "midnight"
  readonly config: ThemeConfig
}

export const BUILTIN_THEMES: readonly BuiltinTheme[] = [
  {
    id: "_default",
    key: "default",
    config: {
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
  },
  {
    id: "_parchment",
    key: "parchment",
    config: {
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
  },
  {
    id: "_slate",
    key: "slate",
    config: {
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
  },
  {
    id: "_sage",
    key: "sage",
    config: {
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
  },
  {
    id: "_midnight",
    key: "midnight",
    config: {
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
  },
]

export const cloneThemeConfig = (config: ThemeConfig): ThemeConfig => ({
  light: {
    paper: { ...config.light.paper },
    ink: { ...config.light.ink },
    brand: { ...config.light.brand },
  },
  dark: {
    paper: { ...config.dark.paper },
    ink: { ...config.dark.ink },
    brand: { ...config.dark.brand },
  },
  ...(config.typography ? { typography: { ...config.typography } } : {}),
})

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isSeed = (v: unknown): v is OklchSeed =>
  typeof v === "object" &&
  v !== null &&
  isFiniteNum((v as OklchSeed).l) &&
  isFiniteNum((v as OklchSeed).c) &&
  isFiniteNum((v as OklchSeed).h)
const isPolarity = (v: unknown): v is ThemePolarity =>
  typeof v === "object" &&
  v !== null &&
  isSeed((v as ThemePolarity).paper) &&
  isSeed((v as ThemePolarity).ink) &&
  isSeed((v as ThemePolarity).brand)

/** Parse and sanitize an exported theme JSON string (either `{ name?, config }` or a bare `ThemeConfig`). */
export const parseThemeImport = (raw: string): { name?: string; config: ThemeConfig } | null => {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    if (!data || typeof data !== "object") return null
    const cfg = (isPolarity(data.light) && isPolarity(data.dark) ? data : data.config) as
      | Record<string, unknown>
      | undefined
    if (!cfg || !isPolarity(cfg.light) || !isPolarity(cfg.dark)) return null
    const config: ThemeConfig = {
      light: {
        paper: clampSeedForRole(cfg.light.paper, "light", "paper"),
        ink: clampSeedForRole(cfg.light.ink, "light", "ink"),
        brand: clampSeedForRole(cfg.light.brand, "light", "brand"),
      },
      dark: {
        paper: clampSeedForRole(cfg.dark.paper, "dark", "paper"),
        ink: clampSeedForRole(cfg.dark.ink, "dark", "ink"),
        brand: clampSeedForRole(cfg.dark.brand, "dark", "brand"),
      },
      ...(cfg.typography && typeof cfg.typography === "object"
        ? { typography: resolveTypography(cfg.typography) }
        : {}),
    }
    const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined
    return { ...(name ? { name } : {}), config }
  } catch {
    return null
  }
}
