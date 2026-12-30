// Parser-free Markdown helpers (plain-prose test and plain-text excerpting; the split into blocks is the runtime's
// `blocks.ts`). Kept free of `mdast-util-from-markdown` so lightweight consumers (`timeline.tsx`) do not pull the full
// Markdown parser.
import { MAY_BE_BLOCK } from "@effect-tavern/runtime/src/blocks.ts"

// Any character/sequence that could trigger Markdown block/inline syntax, GFM autolinks, HTML/entities, or `{{hole}}` marks.
const PLAIN_PROSE_META = /[\n\r*_`~\\[\]<>!&|#$^={}]|https?:|www\.|@/i

/** True when `block` is guaranteed to parse as a single plain-text paragraph (no Markdown, GFM, HTML, or `{{hole}}` marks). */
export const isPlainProse = (block: string): boolean => !PLAIN_PROSE_META.test(block) && !MAY_BE_BLOCK.test(block)

export const prevCodePoint = (s: string, i: number): string => {
  if (i <= 0) return ""
  const lo = s.charCodeAt(i - 1)
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i)
  }
  return s[i - 1]
}

export const nextCodePoint = (s: string, i: number): string => {
  if (i >= s.length) return ""
  const hi = s.charCodeAt(i)
  if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < s.length) {
    const lo = s.charCodeAt(i + 1)
    if (lo >= 0xdc00 && lo <= 0xdfff) return s.slice(i, i + 2)
  }
  return s[i]
}

const EXCERPT_FENCE = /(?:`{3,}|~{3,})[^\n]*/y
const EXCERPT_HR = /(?:[-*_][ \t]*){3,}(?:\r?\n|$)/y
const EXCERPT_PREFIX = /(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/y

/** Fast single-pass plain-text prefix (stops at `max` visible chars) for station/list previews without full AST parse (#313). */
export const excerpt = (text: string, max = 100): string => {
  if (!text) return ""
  let out = ""
  let i = 0
  const n = text.length
  let atLineStart = true
  let needSpace = false
  while (i < n && out.length < max) {
    const ch = text[i]
    if (atLineStart) {
      // Skip leading spaces/tabs and common block markers (#, >, -, *, +, 1., fences, thematic breaks)
      while (i < n && (text[i] === " " || text[i] === "\t")) i++
      if (i >= n) break
      EXCERPT_FENCE.lastIndex = i
      const fence = EXCERPT_FENCE.exec(text)
      if (fence) {
        i += fence[0].length
        atLineStart = false
        continue
      }
      EXCERPT_HR.lastIndex = i
      if (EXCERPT_HR.test(text)) {
        const nl = text.indexOf("\n", i)
        i = nl < 0 ? n : nl + 1
        continue
      }
      EXCERPT_PREFIX.lastIndex = i
      const prefix = EXCERPT_PREFIX.exec(text)
      if (prefix) {
        i += prefix[0].length
        continue
      }
      atLineStart = false
      continue
    }
    if (ch === "\r" || ch === "\n") {
      atLineStart = true
      if (out.length) needSpace = true
      i++
      continue
    }
    if (ch === " " || ch === "\t") {
      if (out.length) needSpace = true
      i++
      continue
    }
    // Skip inline emphasis / code / strikethrough markers (`*`, `_`, `` ` ``, `~~`)
    if (ch === "*" || ch === "_" || ch === "`") {
      i++
      continue
    }
    if (ch === "~" && text[i + 1] === "~") {
      i += 2
      continue
    }
    // Unwrap `[label](url)` or `![alt](url)` within the current line only
    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const start = ch === "!" ? i + 2 : i + 1
      const nl = text.indexOf("\n", start)
      const lineEnd = nl < 0 ? n : nl
      const closeBracket = text.indexOf("]", start)
      if (closeBracket >= start && closeBracket + 1 < lineEnd && text[closeBracket + 1] === "(") {
        let j = closeBracket + 2
        let depth = 1
        while (j < lineEnd && depth > 0) {
          const c = text[j]
          if (c === " " || c === "\t") break
          if (c === "(") depth++
          else if (c === ")") depth--
          j++
        }
        if (depth === 0 && j > closeBracket + 3) {
          const label = text.slice(start, closeBracket).replace(/[*_`]/g, "").trim()
          if (label) {
            if (needSpace) {
              out += " "
              needSpace = false
            }
            out += label.slice(0, max - out.length)
          }
          i = j
          continue
        }
      }
    }
    if (needSpace) {
      out += " "
      needSpace = false
      if (out.length >= max) break
    }
    out += ch
    i++
  }
  return out.trim()
}
