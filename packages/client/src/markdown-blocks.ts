// Parser-free block splitting and plain-text excerpting for Markdown prose. Kept free of `mdast-util-from-markdown`
// so lightweight consumers (`media.ts`, `App.tsx`, `timeline.tsx`) do not pull the full Markdown parser into their chunks.

// a fence opens on a run of three or more backticks (then no backtick on the line: ```a``` is inline code) or tildes
export const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/
export const FENCE_CLOSE = /^ {0,3}[`~]+\s*$/

// Any line that could start a non-paragraph CommonMark/GFM block (heading, blockquote, list, thematic break,
// setext underline, HTML block, link/footnote definition, or fence).
export const MAY_BE_BLOCK =
  /^[ \t]*(?:[#>~`<[]|[-*+](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|\d+[.)](?:[ \t]|$)|[=-]+[ \t]*$)/

// Exact CommonMark/GFM block-level starts (with `codeIndented` disabled), used by `lines()` to decide whether a
// blank-line-delimited cut is plain paragraphs alone without running the full Markdown parser.
const BLOCK_START =
  /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}[^`]*$|~{3,}.*$|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|\[[^\]]+\]:)/
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/
const TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
const HTML_BLOCK =
  /^ {0,3}<(?:!--|\?|![A-Za-z]|!\[CDATA\[|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t/>]|$)|(?:\/[A-Za-z][A-Za-z0-9-]*[ \t]*|[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?)>[ \t]*$)/i

const isPlainParagraphs = (cut: string): boolean => {
  let pos = 0
  let lineIdx = 0
  let prevHasPipe = false
  while (pos <= cut.length) {
    const nl = cut.indexOf("\n", pos)
    const line = nl < 0 ? cut.slice(pos) : cut.slice(pos, nl)
    if (BLOCK_START.test(line)) return false
    if (line.includes("<") && HTML_BLOCK.test(line)) return false
    if (lineIdx > 0) {
      if (SETEXT_UNDERLINE.test(line)) return false
      if ((prevHasPipe || line.includes("|")) && TABLE_DELIM.test(line)) return false
    }
    prevHasPipe = line.includes("|")
    if (nl < 0) break
    pos = nl + 1
    lineIdx++
  }
  return true
}

const LINES_CACHE_MAX = 64
const linesCache = new Map<string, readonly string[]>()

/** A cut's lines as paragraphs: prose written one newline per paragraph (a SillyTavern card, a web-novel model) reads
 *  with the same gap as prose written with blank lines, so a text mixing the two is not two densities. Only a cut that
 *  is paragraphs alone is split (a list, a table, a quote, a setext heading keep their lines), and a hard break (two
 *  trailing spaces or a backslash) stays the tight line, for verse. */
const lines = (cut: string): readonly string[] => {
  if (!cut.includes("\n")) return [cut]
  const cached = linesCache.get(cut)
  if (cached) return cached
  const result = isPlainParagraphs(cut) ? cut.split(/(?<! {2}|\\)\n/) : [cut]
  if (linesCache.size >= LINES_CACHE_MAX) linesCache.clear()
  linesCache.set(cut, result)
  return result
}

// Incremental streaming cache for `blocks()`: when `text` grows by appending after the last committed blank line
// outside any fence (`prefixLen`), earlier blocks cannot change, so only the trailing slice is scanned.
let lastBlocksText = ""
let lastBlocksPrefixLen = 0
let lastBlocksPrefix: string[] = []
let lastBlocksResult: string[] = []

/** A turn's text as blocks: cut at blank lines, and a cut of plain prose at each newline (`lines`), except inside a
 *  fence, which keeps its blank lines and closes at a run of its own character at least as long. */
export const blocks = (text: string): string[] => {
  if (text === lastBlocksText) return lastBlocksResult.slice()
  const reusePrefix = lastBlocksPrefixLen > 0 && text.length > lastBlocksText.length && text.startsWith(lastBlocksText)
  const out = reusePrefix ? lastBlocksPrefix.slice() : []
  let prefixLen = reusePrefix ? lastBlocksPrefixLen : 0
  let prefixCount = out.length
  let cur: string[] = []
  let fence: string | undefined
  let pos = prefixLen
  const n = text.length
  while (pos <= n) {
    const nl = text.indexOf("\n", pos)
    const lineEnd = nl < 0 ? n : nl > pos && text.charCodeAt(nl - 1) === 13 /* \r */ ? nl - 1 : nl
    const line = text.slice(pos, lineEnd)
    const m = FENCE.exec(line)?.slice(1).find(Boolean)
    if (fence) {
      cur.push(line)
      if (m && m[0] === fence[0] && m.length >= fence.length && FENCE_CLOSE.test(line)) fence = undefined
    } else if (!line.trim()) {
      if (cur.length) {
        for (const b of lines(cur.join("\n"))) out.push(b)
        cur = []
      }
      if (nl >= 0) {
        prefixLen = nl + 1
        prefixCount = out.length
      }
    } else {
      if (m) fence = m
      cur.push(line)
    }
    if (nl < 0) break
    pos = nl + 1
  }
  if (cur.length) {
    for (const b of lines(cur.join("\n"))) out.push(b)
  }
  lastBlocksText = text
  lastBlocksPrefixLen = prefixLen
  lastBlocksPrefix = prefixLen > 0 ? out.slice(0, prefixCount) : []
  lastBlocksResult = out
  return out.slice()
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
    // Unwrap `[label](url)` or `![alt](url)`
    if ((ch === "[" || (ch === "!" && text[i + 1] === "[")) && text.indexOf("](", i) > i) {
      const start = ch === "!" ? i + 2 : i + 1
      const closeBracket = text.indexOf("](", start)
      const closeParen = text.indexOf(")", closeBracket + 2)
      if (closeBracket >= start && closeParen > closeBracket) {
        const label = text.slice(start, closeBracket).replace(/[*_`]/g, "").trim()
        if (label) {
          if (needSpace) {
            out += " "
            needSpace = false
          }
          out += label.slice(0, max - out.length)
        }
        i = closeParen + 1
        continue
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
