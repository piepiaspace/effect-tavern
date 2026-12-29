// Every var(--x) in a stylesheet must be defined in src/tokens.css: the token file is the one source of design constants.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { contrastRatio, parseColor } from "@ui-sdk/core/color"
import { BUILTIN_THEMES, PRESET_KEYS } from "@effect-tavern/runtime/src/theme.ts"
import { derivePolarity } from "../src/theme-engine.ts"
import { listSrc, readSrc, stripCommentsKeepLines, walkCssRules } from "./css-rules.ts"

const src = new URL("../src/", import.meta.url).pathname
const defined = new Set(
  [...readFileSync(join(src, "tokens.css"), "utf8").matchAll(/(--[a-z0-9-]+)\s*[:{]/g)].map((m) => m[1]), // or `@property`
)
const used = new Map<string, string>()
for (const f of readdirSync(src)) {
  if (f === "tokens.css" || !f.endsWith(".css")) continue
  for (const m of readFileSync(join(src, f), "utf8").matchAll(/var\((--[a-z0-9-]+)/g)) used.set(m[1], f)
}
// set at runtime on a popup or segmented control by @ui-sdk (its styling contract) or menu.tsx, not design constants
const runtime = new Set([
  "--anchor-width",
  "--rows",
  "--available-height",
  "--transform-origin",
  "--segmented-control-indicator-top",
  "--segmented-control-indicator-left",
  "--segmented-control-indicator-width",
  "--segmented-control-indicator-height",
  "--collapsible-panel-height",
  "--toast-swipe-x",
  "--toast-swipe-y",
  // a side dock's column, set on the panel from the docks' resolved frames (frontend shell-surfaces.tsx)
  "--side-dock",
])
const missing = [...used].filter(([t]) => !defined.has(t) && !runtime.has(t))
test("every token used is defined and spacing stays on the rulers", () => {
  assert.deepEqual(missing, [], `undefined tokens: ${missing.map(([t, f]) => `${t} (${f})`).join(", ")}`)
  for (const f of readdirSync(src)) {
    if (f === "tokens.css" || !f.endsWith(".css")) continue
    // blank comments out, keeping newlines so line numbers hold
    const text = readFileSync(join(src, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    for (const m of text.matchAll(ruled)) {
      if (!literal.test(m[2])) continue
      const line = text.slice(0, m.index).split("\n").length
      off.push(`${f}:${line} ${m[0].replace(/\s+/g, " ").trim()}`)
    }
  }
  assert.deepEqual(off, [], `radius or spacing off the token rulers:\n${off.join("\n")}`)
})

// Radius and spacing come off the rulers: no px or rem literal in a border-radius, padding, margin or gap outside tokens.css.
const ruled =
  /(?<![\w-])(border(?:-[a-z]+)*-radius|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?|gap|row-gap|column-gap)\s*:([^;{}]*)/g

const literal = /(?<![\w.-])-?(\d*\.)?\d+(px|rem)\b/

/** A continuous corner is a radius and a shape: one without the other is a rounder card, or a dented one. */
test("a card's and a dialog's radius come with their shape", () => {
  const bare: string[] = []
  for (const f of readdirSync(src)) {
    if (f === "tokens.css" || !f.endsWith(".css")) continue
    const text = readFileSync(join(src, f), "utf8")
    for (const m of text.matchAll(/border-radius:\s*([^;]*);\s*([^;]*;)?/g)) {
      const shape = m[1] === "inherit" ? "inherit" : /--smooth|--radius-(card|dialog)/.test(m[1]) ? "var(--corner)" : ""
      if (!shape || (m[2]?.startsWith(`corner-shape: ${shape}`) && (shape === "inherit" || m[1].includes("--smooth"))))
        continue
      bare.push(`${f}:${text.slice(0, m.index).split("\n").length} ${m[0]}`)
    }
  }
  assert.deepEqual(bare, [], `corners without their shape:\n${bare.join("\n")}`)
})

const off: string[] = []

// Color literals live in tokens.css only (exempting alpha-only mask / mask-image declarations).
const maskDecl = /(?<![\w-])(?:-webkit-)?mask(?:-image)?\s*:[^;{}]*/g
const colorLiteral =
  /(?<![\w-])#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/gi

test("color literals stay in tokens.css", () => {
  const stray: string[] = []
  for (const f of readdirSync(src)) {
    if (f === "tokens.css" || !f.endsWith(".css")) continue
    const text = readFileSync(join(src, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
      .replace(maskDecl, (m) => m.replace(/[^\n]/g, " "))
    for (const m of text.matchAll(colorLiteral)) {
      const line = text.slice(0, m.index).split("\n").length
      stray.push(`${f}:${line} ${m[0]}`)
    }
  }
  assert.deepEqual(stray, [], `color literals outside tokens.css:\n${stray.join("\n")}`)
})

test("An anchored box names an anchor that exists: without one it falls to the viewport's corner", () => {
  // An anchored box names an anchor that exists: without one it falls to the viewport's corner (the jump to the latest
  // turn did, when the composer's menu stopped needing the box's name).
  const css = readdirSync(src)
    .filter((f) => f.endsWith(".css"))
    .map((f) => readFileSync(join(src, f), "utf8"))
    .join("\n")
  const anchors = new Set([...css.matchAll(/anchor-name:\s*(--[a-z0-9-]+)/g)].map((m) => m[1]))
  const adrift = [...css.matchAll(/position-anchor:\s*(--[a-z0-9-]+)/g)].map((m) => m[1]).filter((a) => !anchors.has(a))
  assert.deepEqual(adrift, [], `position-anchor without an anchor-name: ${adrift.join(", ")}`)
})

// Separate UI hierarchy with tonal surface steps and whitespace instead of directional divider borders,
// and reserve monospace (`--font-mono`) strictly for code/markdown/diagnostics/hex color editors.
const DIVIDER_EXEMPT_CSS = new Set(["reader.css", "inspector.css"])
const MONO_EXEMPT_CSS = new Set([
  "code.css", // fenced code blocks (code.tsx)
  "controls.css", // .mono utility for <code>/<pre>/diagnostic views
  "inspector.css", // developer trace & JSON viewer
  "prompt-tree.css", // developer prompt tree inspector
  "reader.css", // markdown <code>/<pre> blocks
])

const dividerBorderDecl = /(?<![\w-])border-(?:top|bottom|left|right|inline-start|inline-end)\s*:(?!\s*(?:0|none)\b)/g
const monoDecl = /var\(--font-mono\)/g

test("directional hairline divider borders stay out of UI stylesheets", () => {
  const stray: string[] = []
  for (const f of readdirSync(src).sort()) {
    if (!f.endsWith(".css") || f === "tokens.css" || f === "tailwind.css" || DIVIDER_EXEMPT_CSS.has(f)) continue
    const text = readFileSync(join(src, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    for (const m of text.matchAll(dividerBorderDecl)) {
      const line = text.slice(0, m.index).split("\n").length
      stray.push(`${f}:${line} ${m[0].trim()}`)
    }
  }
  assert.deepEqual(stray, [], `directional divider borders in UI CSS:\n${stray.join("\n")}`)
})

test("monospace font-family stays restricted to code and diagnostic stylesheets", () => {
  const stray: string[] = []
  for (const f of readdirSync(src).sort()) {
    if (!f.endsWith(".css") || f === "tokens.css" || f === "tailwind.css" || MONO_EXEMPT_CSS.has(f)) continue
    // Allow explicit `code { font-family: var(--font-mono) }` rules in any stylesheet
    const text = readFileSync(join(src, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
      .replace(/(?:^|\n)\s*code\s*\{[^}]*\}/g, (m) => m.replace(/[^\n]/g, " "))
    for (const m of text.matchAll(monoDecl)) {
      const line = text.slice(0, m.index).split("\n").length
      stray.push(`${f}:${line} ${m[0]}`)
    }
  }
  assert.deepEqual(stray, [], `--font-mono outside code/diagnostic stylesheets:\n${stray.join("\n")}`)
})

// ── The budget ──
const tokenSheet = stripCommentsKeepLines(readSrc("tokens.css"))
const tokenNames = [...new Set([...tokenSheet.matchAll(/(?<![\w-])(--[a-z0-9-]+)\s*[:{]/g)].map((m) => m[1]))]

/** Tokens a dependency reads, by the file that reads them: nothing in src/ names them. */
const READ_BY = { "--kl-bg": "kubai-icons/dist/line.js" }

test("every token is read somewhere: one nobody reads is deleted", () => {
  const read = new Set<string>()
  const readBy = (text: string, by: RegExp) => {
    for (const [, name] of text.matchAll(by)) read.add(name)
  }
  for (const f of listSrc(".css")) readBy(stripCommentsKeepLines(readSrc(f)), /var\(\s*(--[a-z0-9-]+)/g)
  // a script reads one by `var()` in a utility, or by its name (`getPropertyValue("--x")`)
  const scripts = [...listSrc(".ts", ".tsx").map(readSrc), readFileSync(join(src, "../index.html"), "utf8")]
  for (const text of scripts) readBy(text, /(?:var\(\s*|["'`])(--[a-z0-9-]+)/g)
  for (const [name, file] of Object.entries(READ_BY))
    if (readFileSync(join(src, "../node_modules", file), "utf8").includes(name)) read.add(name)
  assert.deepEqual(
    tokenNames.filter((name) => !read.has(name)),
    [],
    "tokens nobody reads",
  )
})

/** The scales as they stand. A new step is a change to the design system: it is argued for, then written here too. */
const SCALES = {
  space: "space-half space-1 space-2 space-3 space-4 space-5 space-6 space-7",
  radius: "radius-sm radius radius-card radius-dialog radius-pill",
  smooth: "smooth smooth-card smooth-dialog",
  control: "control control-sm control-key control-lg",
  text: "text-caption text-footnote text-body text-heading text-prose text-field text-title",
  leading: "leading-tight leading-body leading-prose",
  surface: "surface-0 surface-1 surface-2 surface-3",
  ink: "ink ink-2 ink-3",
  alpha: "alpha-1 alpha-2 alpha-3 alpha-4",
}
const TOKEN_BUDGET = 174

test("the scales are frozen and the budget is spent: no page brings a token of its own", () => {
  for (const [family, steps] of Object.entries(SCALES)) {
    const own = tokenNames.filter((name) => name === `--${family}` || name.startsWith(`--${family}-`))
    assert.deepEqual(
      own.toSorted(),
      steps
        .split(" ")
        .map((step) => `--${step}`)
        .toSorted(),
      `--${family}*`,
    )
  }
  assert.equal(
    tokenNames.length,
    TOKEN_BUDGET,
    "tokens in tokens.css: spend an existing one, or move the budget with it",
  )
})

// ── The height ruler ──
const RULER = new Set([24, 32, 40, 48])
const DRAWN = 20 // up to here a height is a mark's: a dot, a glyph, a slider's track
/** Pictures, not controls: what they measure is their own drawing. */
const ARTWORK: Record<string, number> = {
  "appearance.css .appearance-chip": 52, // two sheets of one paper, one under the other
  "chat.css .chat-bubbles": 58, // the empty chat's two bubbles
  "shell.css .card-stack": 62, // the empty shelf's fanned cards
  "shell.css .card-stack-card": 50,
}
const offRuler = (value: string) =>
  [...value.matchAll(/(?<![\w.])(\d*\.?\d+)px/g)].map((m) => Number(m[1])).filter((n) => n > DRAWN && !RULER.has(n))

test("heights stand on 24 / 32 / 40 / 48", () => {
  const off: string[] = []
  const drawn = new Set<string>()
  for (const f of listSrc(".css")) {
    if (f === "tokens.css") continue
    for (const rule of walkCssRules(readSrc(f)))
      for (const d of rule.decls) {
        if (!/^(?:min-)?(?:height|block-size)$/.test(d.prop)) continue
        for (const n of offRuler(d.value)) {
          const at = `${f} ${rule.fullSelector}`
          if (ARTWORK[at] === n) drawn.add(at)
          else off.push(`${f}:${d.line} ${rule.fullSelector} { ${d.prop}: ${d.value} }`)
        }
      }
  }
  // the same in a utility: `h-[46px]`, `min-h-[44px]`, `size-[36px]`
  for (const f of listSrc(".ts", ".tsx"))
    for (const [i, line] of readSrc(f).split("\n").entries())
      for (const [utility, value] of line.matchAll(/(?<![\w-])(?:min-h|h|size)-\[([^\]]*)\]/g))
        if (offRuler(value).length) off.push(`${f}:${i + 1} ${utility}`)
  assert.deepEqual(off, [], `heights off the ruler:\n${off.join("\n")}`)
  assert.deepEqual(
    Object.keys(ARTWORK).filter((at) => !drawn.has(at)),
    [],
    "artwork no longer drawn at that height",
  )
})

// ── Contrast, on every paper ──
type Side = "light" | "dark"
const root = walkCssRules(readSrc("tokens.css")).find((rule) => rule.fullSelector === ":root")!
/** What `:root` says of a token: at rest, or under `prefers-contrast: more`, the later of its two where it has two. */
const said = (name: string, more: boolean) => {
  const values = root.decls.filter((d) => d.prop === name).map((d) => d.value)
  assert.ok(values.length > 0, `${name} is not on :root`)
  return more ? values.at(-1)! : values[0]
}
/** A token down to the color it is on one side, `paper` standing in for the tokens a preset writes over. */
const colorOf = (value: string, side: Side, more: boolean, paper: Record<string, string>): string => {
  const name = /^var\((--[a-z0-9-]+)\)$/.exec(value)?.[1]
  if (name) return paper[name] ?? colorOf(said(name, more), side, more, paper)
  const pair = /^light-dark\(\s*(.+?)\s*,\s*(.+?)\s*\)$/.exec(value)
  return pair ? colorOf(pair[side === "light" ? 1 : 2], side, more, paper) : value
}

test("on every paper, day and night, the inks read at 4.5:1 and the focus rings at 3:1", () => {
  const low: string[] = []
  for (const preset of PRESET_KEYS)
    for (const side of ["light", "dark"] as const)
      for (const more of [false, true]) {
        const d = derivePolarity(BUILTIN_THEMES[preset][side], side)
        // the default paper is tokens.css as it stands (theme-engine.ts writes no sheet for it)
        const paper: Record<string, string> =
          preset === "default"
            ? {}
            : {
                "--surface-0": d.surface0,
                "--surface-1": d.surface1,
                "--surface-2": d.surface2,
                "--surface-3": d.surface3,
                "--ink": d.ink,
                "--ink-2": more ? d.ink2Contrast : d.ink2,
                "--ink-3": more ? d.ink3Contrast : d.ink3,
              }
        const color = (name: string) => parseColor(colorOf(`var(${name})`, side, more, paper))!
        const pairs = [
          ...["--ink", "--ink-2", "--ink-3"].map((ink) => [ink, 4.5] as const),
          ...["--ring", "--field-ring"].map((ring) => [ring, 3] as const),
        ]
        for (const [front, floor] of pairs)
          for (const back of ["--surface-0", "--surface-1", "--surface-2", "--surface-3", "--field"]) {
            const ratio = contrastRatio(color(front), color(back))
            if (ratio < floor)
              low.push(`${preset} ${side}${more ? " (more)" : ""} ${front} on ${back}: ${ratio.toFixed(2)}`)
          }
      }
  assert.deepEqual(low, [])
})
