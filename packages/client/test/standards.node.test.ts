// Mechanical client invariants: zero `!important` in stylesheets (cascade order via `@layer` owns specificity),
// Solid 2.0 runtime/diagnostics packages pinned to the exact same version, and lightweight zero-dependency CSS
// guardrails (no redundant box-sizing, touch-safe :hover gating, and no self-box geometry shift on :hover).
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { test } from "vite-plus/test"

const clientDir = join(import.meta.dirname, "..")
const srcDir = join(clientDir, "src")

const listSrc = (ext: string) =>
  readdirSync(srcDir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(ext))

const stripCommentsKeepLines = (css: string) => css.replaceAll(/\/\*[\s\S]*?\*\//g, (c) => c.replaceAll(/[^\n]/g, " "))

interface CssRule {
  header: string
  line: number
  mediaStack: string[]
  decls: { prop: string; value: string; line: number; exempt: boolean }[]
}

/** Lightweight brace-stack CSS rule walker supporting native nesting and @media blocks. */
const walkCssRules = (raw: string): CssRule[] => {
  const clean = stripCommentsKeepLines(raw)
  const rules: CssRule[] = []
  const stack: { header: string; isMedia: boolean; rule?: CssRule }[] = []
  let buf = ""
  let bufStartLine = 1
  let line = 1
  const rawLines = raw.split("\n")

  const flushDecl = (text: string, declLine: number) => {
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith("@")) return
    const colon = trimmed.indexOf(":")
    if (colon < 0) return
    const prop = trimmed.slice(0, colon).trim().toLowerCase()
    const value = trimmed.slice(colon + 1).trim()
    const current = stack.findLast((s) => s.rule)?.rule
    if (!current || !prop) return
    const exempt =
      (rawLines[declLine - 1] ?? "").includes("hover-geometry: ok") ||
      (rawLines[declLine - 2] ?? "").includes("hover-geometry: ok")
    current.decls.push({ prop, value, line: declLine, exempt })
  }

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (ch === "\n") {
      line++
      buf += ch
      continue
    }
    if (ch === "{") {
      const header = buf.trim().replaceAll(/\s+/g, " ")
      const isMedia = /^@media\b/i.test(header)
      const isAt = header.startsWith("@")
      const mediaStack = stack.filter((s) => s.isMedia).map((s) => s.header)
      const rule = isAt ? undefined : { header, line: bufStartLine, mediaStack, decls: [] }
      if (rule) rules.push(rule)
      stack.push({ header, isMedia, rule })
      buf = ""
      bufStartLine = line
    } else if (ch === "}") {
      flushDecl(buf, bufStartLine)
      stack.pop()
      buf = ""
      bufStartLine = line
    } else if (ch === ";") {
      flushDecl(buf, bufStartLine)
      buf = ""
      bufStartLine = line
    } else {
      if (!buf.trim()) bufStartLine = line
      buf += ch
    }
  }
  return rules
}

/** True when a comma-separated selector list has at least one branch whose subject (after the last combinator) matches :hover. */
const hasSelfHoverSubject = (selector: string): boolean => {
  const splitTop = (s: string) => {
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(" || s[i] === "[") depth++
      else if (s[i] === ")" || s[i] === "]") depth--
      else if (s[i] === "," && depth === 0) {
        parts.push(s.slice(start, i).trim())
        start = i + 1
      }
    }
    parts.push(s.slice(start).trim())
    return parts.filter(Boolean)
  }
  const branchSelfHovers = (branch: string): boolean => {
    // Strip trailing combinator-separated ancestors; check only the final compound selector (subject).
    let depth = 0
    let lastComb = -1
    for (let i = 0; i < branch.length; i++) {
      const ch = branch[i]
      if (ch === "(" || ch === "[") depth++
      else if (ch === ")" || ch === "]") depth--
      else if (depth === 0 && /[\s>+~]/.test(ch)) lastComb = i
    }
    const subject = branch.slice(lastComb + 1)
    if (/::[a-z-]+/i.test(subject)) return false
    if (/:hover\b/.test(subject)) {
      // Unwrap :is(...) / :where(...) if :hover is inside it.
      const m = subject.match(/^:(?:is|where)\((.+)\)(.*)$/)
      if (m) return splitTop(m[1]).some(branchSelfHovers) || /:hover\b/.test(m[2])
      return true
    }
    return false
  }
  return splitTop(selector).some(branchSelfHovers)
}

const HOVER_GEOMETRY_PROPS = new Set([
  "transform",
  "translate",
  "scale",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-block",
  "margin-block-start",
  "margin-block-end",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-block",
  "padding-block-start",
  "padding-block-end",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "inset-block",
  "inset-inline",
])

const isIdentityGeometry = (prop: string, value: string): boolean => {
  const v = value.trim().toLowerCase()
  if (v === "none" || v === "0" || v === "0px") return true
  if (prop === "scale" && v === "1") return true
  if (prop === "translate" && /^0(?:px|%|rem)?(?:\s+0(?:px|%|rem)?)*$/.test(v)) return true
  return false
}

test("client stylesheets override @ui-sdk via @layer without !important", () => {
  const hits: string[] = []
  for (const rel of listSrc(".css")) {
    const raw = readFileSync(join(srcDir, rel), "utf8")
    const stripped = raw.replaceAll(/\/\*[\s\S]*?\*\//g, "")
    if (/!\s*important\b/i.test(stripped)) hits.push(rel)
  }
  assert.deepEqual(hits, [], `unexpected !important in: ${hits.join(", ")}`)
})

test("solid-js, @solidjs/web, and @solidjs/diagnostics are pinned to the same version", () => {
  const pkg = JSON.parse(readFileSync(join(clientDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const solid = deps["solid-js"]
  const web = deps["@solidjs/web"]
  const diagnostics = deps["@solidjs/diagnostics"]
  assert.ok(solid && web && diagnostics, "expected solid-js, @solidjs/web, and @solidjs/diagnostics in package.json")
  assert.equal(web, solid, `@solidjs/web (${web}) must match solid-js (${solid})`)
  assert.equal(diagnostics, solid, `@solidjs/diagnostics (${diagnostics}) must match solid-js (${solid})`)
})

test("no redundant box-sizing outside tokens.css and no box-border in TSX", () => {
  const hits: string[] = []
  for (const rel of listSrc(".css")) {
    if (rel === "tokens.css") continue
    const clean = stripCommentsKeepLines(readFileSync(join(srcDir, rel), "utf8"))
    if (/\bbox-sizing\s*:/i.test(clean)) hits.push(rel)
  }
  for (const rel of listSrc(".tsx")) {
    const raw = readFileSync(join(srcDir, rel), "utf8")
    if (/\bbox-border\b/.test(raw)) hits.push(rel)
  }
  assert.deepEqual(hits, [], `redundant box-sizing / box-border in: ${hits.join(", ")}`)
})

test("all :hover rules in client stylesheets sit inside @media (hover: hover)", () => {
  const hits: string[] = []
  for (const rel of listSrc(".css")) {
    const raw = readFileSync(join(srcDir, rel), "utf8")
    for (const rule of walkCssRules(raw)) {
      if (!/:hover\b/.test(rule.header)) continue
      const inHoverMedia = rule.mediaStack.some((m) => /\bhover\s*:\s*hover\b/.test(m))
      const inReducedMotion = rule.mediaStack.some((m) => /\bprefers-reduced-motion\s*:\s*reduce\b/.test(m))
      if (!inHoverMedia && !inReducedMotion) hits.push(`${rel}:${rule.line} ${rule.header}`)
    }
  }
  assert.deepEqual(hits, [], `unguarded :hover outside @media (hover: hover):\n${hits.join("\n")}`)
})

test("no self-box geometry shift on :hover (prevents edge death-flickering)", () => {
  const hits: string[] = []
  for (const rel of listSrc(".css")) {
    const raw = readFileSync(join(srcDir, rel), "utf8")
    for (const rule of walkCssRules(raw)) {
      if (!hasSelfHoverSubject(rule.header)) continue
      for (const d of rule.decls) {
        if (d.exempt || !HOVER_GEOMETRY_PROPS.has(d.prop) || isIdentityGeometry(d.prop, d.value)) continue
        hits.push(`${rel}:${d.line} ${rule.header} { ${d.prop}: ${d.value} }`)
      }
    }
  }
  assert.deepEqual(hits, [], `self-box geometry shift on :hover:\n${hits.join("\n")}`)
})
