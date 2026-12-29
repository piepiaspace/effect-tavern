// The client's stylesheets as rules, for the checks that read them (tokens.test.ts, standards.node.test.ts): a brace-stack
// walker over native nesting and @media, with no parser of its own to install.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const srcDir = join(import.meta.dirname, "../src")

export const listSrc = (...exts: string[]) =>
  readdirSync(srcDir, { recursive: true })
    .map(String)
    .filter((f) => exts.some((ext) => f.endsWith(ext)))
    .sort()

export const readSrc = (rel: string) => readFileSync(join(srcDir, rel), "utf8")

/** Comments blanked out, newlines kept, so line numbers hold. */
export const stripCommentsKeepLines = (css: string) =>
  css.replaceAll(/\/\*[\s\S]*?\*\//g, (c) => c.replaceAll(/[^\n]/g, " "))

export interface CssRule {
  header: string
  fullSelector: string
  line: number
  mediaStack: string[]
  decls: { prop: string; value: string; line: number; exempt: boolean }[]
}

/** Combine parent and child selectors across CSS nesting (replacing `&` or joining with descendant space). */
const joinNested = (parent: string, child: string): string =>
  !parent ? child : child.includes("&") ? child.replaceAll("&", parent) : `${parent} ${child}`

/** Lightweight brace-stack CSS rule walker supporting native nesting and @media blocks. */
export const walkCssRules = (raw: string): CssRule[] => {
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
      const parentSel = stack.findLast((s) => s.rule)?.rule?.fullSelector ?? ""
      const fullSelector = isAt ? "" : joinNested(parentSel, header)
      const rule = isAt ? undefined : { header, fullSelector, line: bufStartLine, mediaStack, decls: [] }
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
