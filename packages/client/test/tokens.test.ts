// Every var(--x) in a stylesheet must be defined in src/tokens.css: the token file is the one source of design constants.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const src = new URL("../src/", import.meta.url).pathname
const defined = new Set(
  [...readFileSync(join(src, "tokens.css"), "utf8").matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
)
const used = new Map<string, string>()
for (const f of readdirSync(src)) {
  if (f === "tokens.css" || !f.endsWith(".css")) continue
  for (const m of readFileSync(join(src, f), "utf8").matchAll(/var\((--[a-z0-9-]+)/g)) used.set(m[1], f)
}
// set at runtime on a popup or segmented control by @ui-sdk (its styling contract), not design constants
const runtime = new Set([
  "--anchor-width",
  "--available-height",
  "--segmented-control-indicator-top",
  "--segmented-control-indicator-left",
  "--segmented-control-indicator-width",
  "--segmented-control-indicator-height",
  "--toast-swipe-x",
  "--toast-swipe-y",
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
