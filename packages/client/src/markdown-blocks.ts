// Parser-free Markdown helpers (fence/block heuristics and plain-text excerpting). Kept free of
// `mdast-util-from-markdown` so lightweight consumers (`timeline.tsx`) do not pull the full Markdown parser.

// a fence opens on a run of three or more backticks (then no backtick on the line: ```a``` is inline code) or tildes
export const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/
export const FENCE_CLOSE = /^ {0,3}[`~]+\s*$/

// Any line that could start a non-paragraph CommonMark/GFM block (heading, blockquote, list, thematic break,
// setext underline, HTML block, link/footnote definition, or fence).
export const MAY_BE_BLOCK =
  /^[ \t]*(?:[#>~`<]|\[[^\n\]]+\]:|[-*+](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|\d+[.)](?:[ \t]|$)|[=-]+[ \t]*$)/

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
