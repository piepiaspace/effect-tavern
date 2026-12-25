// Every var(--x) in a stylesheet must be defined in src/tokens.css: the token file is the one source of design constants.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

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
  "appearance.css", // hex color code input & token swatches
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
