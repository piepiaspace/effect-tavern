// The prose as Markdown, one block at a time. The narrator (and a card's opening) writes the GFM subset the
// AI-RP ecosystem writes: `**` and `*` for the two voices (which is which is the card's convention, not ours),
// headings, lists, quotes, tables, fences, `---` for a scene cut. A turn is split into blocks at blank lines, as
// the reader has always been, so a finished block parses once and only the block being written re-parses per frame
// (streamdown's split; a fence keeps its blank lines). Three deviations from CommonMark, each a defect in a story:
// indented code is off (a line indented by spaces or a tab is a paragraph; SillyTavern renders such an opening as a
// code block), raw HTML is text (prose is the narrator's channel and is read back to the model; a status bar in HTML
// belongs to products, never here), and an image is its alt text (a model's URL is a tracker). The block in flight
// is mended first: an unclosed `**` is closed on the display tree, never in the text.
import type { Nodes, PhrasingContent, RootContent } from "mdast"
import { fromMarkdown, type Options } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly" // CommonMark's flanking rules fail beside CJK punctuation (**“对吧？”**她): fixed
import { gfm } from "micromark-extension-gfm"
import { excerpt, FENCE, FENCE_CLOSE, MAY_BE_BLOCK } from "./markdown-blocks.ts"

export { excerpt }
export type { PhrasingContent, RootContent }

// micromark's own switch for a construct: no indented code (the fenced kind stays)
const markdownOptions: Options = {
  extensions: [gfm(), cjkFriendlyExtension(), { disable: { null: ["codeIndented"] } }],
  mdastExtensions: [gfmFromMarkdown()],
}

// Characters or tokens (other than `*`) that can trigger inline Markdown, HTML, entities, escapes, or GFM autolinks.
const OTHER_INLINE_META = /[_`~\\[\]<>!&]|https?:|www\.|@/i
const ASCII_ALNUM = /[A-Za-z0-9]/
const ASCII_PUNCT = /[!"#$%&'()+,\-./:;<=>?@^`{|}~]/
const UNICODE_PUNCT = /[\p{P}\p{S}]/u
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/** Fast-path a single-line plain paragraph that contains only non-nested `**strong**` / `*emphasis*` spans.
 *  Returns `null` on any ambiguous case (3+ `*`, nesting, flanking edge cases, unclosed marks) so `fromMarkdown` decides. */
const parseSimpleStars = (s: string): PhrasingContent[] | null => {
  const out: PhrasingContent[] = []
  let i = 0
  let textStart = 0
  const n = s.length
  while (i < n) {
    if (s.charCodeAt(i) !== 42 /* * */) {
      i++
      continue
    }
    let run = 1
    while (i + run < n && s.charCodeAt(i + run) === 42) run++
    if (run > 2) return null // *** or longer: let fromMarkdown handle nesting/rules
    const openEnd = i + run
    const beforeOpen = prevCodePoint(s, i)
    const afterOpen = nextCodePoint(s, openEnd)
    if (afterOpen === "" || /\s/.test(afterOpen)) return null
    if (beforeOpen !== "" && !/\s/.test(beforeOpen) && !UNICODE_PUNCT.test(beforeOpen) && UNICODE_PUNCT.test(afterOpen))
      return null

    // Find the matching closing run of the same length, rejecting any `*` inside (no nesting).
    let j = openEnd
    while (j < n && s.charCodeAt(j) !== 42) j++
    if (j >= n || j === openEnd) return null
    let closeRun = 0
    while (j + closeRun < n && s.charCodeAt(j + closeRun) === 42) closeRun++
    if (closeRun !== run) return null
    const closeEnd = j + closeRun
    const beforeClose = prevCodePoint(s, j)
    const afterClose = nextCodePoint(s, closeEnd)
    if (beforeClose === "" || /\s/.test(beforeClose)) return null
    if (
      afterClose !== "" &&
      !/\s/.test(afterClose) &&
      !UNICODE_PUNCT.test(afterClose) &&
      UNICODE_PUNCT.test(beforeClose)
    )
      return null

    if (i > textStart) out.push({ type: "text", value: s.slice(textStart, i) })
    const inner: PhrasingContent[] = [{ type: "text", value: s.slice(openEnd, j) }]
    out.push(run === 2 ? { type: "strong", children: inner } : { type: "emphasis", children: inner })
    i = closeEnd
    textStart = closeEnd
  }
  if (textStart < n) out.push({ type: "text", value: s.slice(textStart) })
  return out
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
  let plainParagraphs = !cut.includes("|")
  if (plainParagraphs) {
    let pos = 0
    while (pos <= cut.length) {
      const nl = cut.indexOf("\n", pos)
      const line = nl < 0 ? cut.slice(pos) : cut.slice(pos, nl)
      if (MAY_BE_BLOCK.test(line)) {
        plainParagraphs = false
        break
      }
      if (nl < 0) break
      pos = nl + 1
    }
  }
  const result =
    plainParagraphs || parse(cut).every((n) => n.type === "paragraph") ? cut.split(/(?<! {2}|\\)\n/) : [cut]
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

const MEND_THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const MEND_QUOTE = />[ \t]?/y
const MEND_HEADING = /#{1,6}[ \t]+/y
const MEND_LIST = /(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/y
const MEND_AUTOLINK =
  /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*(?:>|$)|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*>)/y
const MEND_BARE_URL = /(?:https?:\/\/|www\.)[^\s<>]+/iy
const MEND_BARE_URL_BEFORE = /[\s([{"'“「『（【]/

const prevCodePoint = (s: string, i: number): string => {
  if (i <= 0) return ""
  const lo = s.charCodeAt(i - 1)
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i)
  }
  return s[i - 1]
}

const nextCodePoint = (s: string, i: number): string => {
  if (i >= s.length) return ""
  const hi = s.charCodeAt(i)
  if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < s.length) {
    const lo = s.charCodeAt(i + 1)
    if (lo >= 0xdc00 && lo <= 0xdfff) return s.slice(i, i + 2)
  }
  return s[i]
}

/** Starting at `(` after `]`, scan a CommonMark link destination (+ optional title) and return the index after the
 *  closing `)`, or `s.length` while streaming an unclosed destination, so URLs containing `*`/`_`/`~` are not mended. */
const skipLinkDest = (s: string, start: number): number => {
  const n = s.length
  let j = start + 1
  while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\n" || s[j] === "\r")) j++
  if (j >= n) return n
  if (s[j] === "<") {
    j++
    while (j < n) {
      if (s[j] === "\\" && j + 1 < n) {
        j += 2
        continue
      }
      if (s[j] === ">") {
        j++
        break
      }
      if (s[j] === "\n" || s[j] === "<") return start + 1
      j++
    }
  } else {
    let parens = 0
    while (j < n) {
      const c = s[j]
      if (c === "\\" && j + 1 < n) {
        j += 2
        continue
      }
      if (c === "(") {
        parens++
        j++
        continue
      }
      if (c === ")") {
        if (parens === 0) return j + 1
        parens--
        j++
        continue
      }
      if (c === " " || c === "\t" || c === "\n" || c === "\r") break
      j++
    }
  }
  while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\n" || s[j] === "\r")) j++
  if (j >= n) return n
  if (s[j] === ")") return j + 1
  const quote = s[j]
  if (quote === '"' || quote === "'" || quote === "(") {
    const endQuote = quote === "(" ? ")" : quote
    j++
    while (j < n) {
      if (s[j] === "\\" && j + 1 < n) {
        j += 2
        continue
      }
      if (s[j] === endQuote) {
        j++
        break
      }
      j++
    }
    while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\n" || s[j] === "\r")) j++
    if (j >= n) return n
    if (s[j] === ")") return j + 1
  }
  return start + 1
}

interface OpenDelim {
  char: "*" | "_" | "~"
  len: number
  endPos: number
}

/** The block still being written, its unclosed marks closed for display (the text itself is never changed): the
 *  same string back when nothing is open, so a memo over it holds. */
export const mend = (block: string): string => {
  if (!block) return block
  const n = block.length
  const stack: OpenDelim[] = []
  let codeSpan: { len: number; endPos: number } | null = null
  let fence: string | undefined
  let openBrackets = 0
  let i = 0
  let atLineStart = true

  while (i < n) {
    if (atLineStart && !codeSpan) {
      const nl = block.indexOf("\n", i)
      const lineEnd = nl < 0 ? n : nl > i && block.charCodeAt(nl - 1) === 13 /* \r */ ? nl - 1 : nl
      const line = block.slice(i, lineEnd)
      const m = FENCE.exec(line)?.slice(1).find(Boolean)
      if (fence) {
        if (m && m[0] === fence[0] && m.length >= fence.length && FENCE_CLOSE.test(line)) fence = undefined
        i = nl < 0 ? n : nl + 1
        continue
      }
      if (m) {
        fence = m
        stack.length = 0
        openBrackets = 0
        i = nl < 0 ? n : nl + 1
        continue
      }
      while (i < lineEnd && (block[i] === " " || block[i] === "\t")) i++
      if (i < lineEnd && MEND_THEMATIC_BREAK.test(block.slice(i, lineEnd))) {
        stack.length = 0
        openBrackets = 0
        i = nl < 0 ? n : nl + 1
        continue
      }
      while (i < lineEnd) {
        MEND_QUOTE.lastIndex = i
        const q = MEND_QUOTE.exec(block)
        if (!q || i + q[0].length > lineEnd) break
        i += q[0].length
        while (i < lineEnd && (block[i] === " " || block[i] === "\t")) i++
      }
      MEND_HEADING.lastIndex = i
      const h = MEND_HEADING.exec(block)
      if (h && i + h[0].length <= lineEnd) {
        stack.length = 0
        openBrackets = 0
        i += h[0].length
      } else {
        MEND_LIST.lastIndex = i
        const l = MEND_LIST.exec(block)
        if (l && i + l[0].length <= lineEnd) {
          stack.length = 0
          openBrackets = 0
          i += l[0].length
        }
      }
      atLineStart = false
      if (i >= lineEnd) {
        i = nl < 0 ? n : nl + 1
        atLineStart = true
        continue
      }
    }

    const ch = block[i]
    if (ch === "\n") {
      i++
      atLineStart = true
      continue
    }
    if (ch === "`") {
      let run = 1
      while (i + run < n && block[i + run] === "`") run++
      if (codeSpan) {
        if (run === codeSpan.len) codeSpan = null
      } else {
        codeSpan = { len: run, endPos: i + run }
      }
      i += run
      continue
    }
    if (codeSpan) {
      i++
      continue
    }
    if (ch === "\\" && i + 1 < n) {
      i += 2
      continue
    }
    if (ch === "[") {
      openBrackets++
      i++
      continue
    }
    if (ch === "]" && openBrackets > 0) {
      openBrackets--
      if (i + 1 < n && block[i + 1] === "(") {
        i = skipLinkDest(block, i + 1)
        continue
      }
      i++
      continue
    }
    if (ch === "<") {
      MEND_AUTOLINK.lastIndex = i
      const auto = MEND_AUTOLINK.exec(block)
      if (auto) {
        i += auto[0].length
        continue
      }
    }
    if (
      (ch === "h" || ch === "H" || ch === "w" || ch === "W") &&
      (i === 0 || MEND_BARE_URL_BEFORE.test(block[i - 1]))
    ) {
      MEND_BARE_URL.lastIndex = i
      const bare = MEND_BARE_URL.exec(block)
      if (bare) {
        i += bare[0].length
        continue
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 1
      while (i + run < n && block[i + run] === ch) run++
      const before = prevCodePoint(block, i)
      const after = nextCodePoint(block, i + run)
      let canOpen = false
      let canClose = false
      if (ch === "~") {
        if (run === 2) {
          canOpen = after !== "" && !/\s/.test(after)
          canClose = before !== "" && !/\s/.test(before)
        }
      } else if (ch === "*") {
        if (run <= 3) {
          canOpen = after !== "" && !/\s/.test(after) && !(ASCII_ALNUM.test(before) && ASCII_PUNCT.test(after))
          canClose = before !== "" && !/\s/.test(before) && !(ASCII_PUNCT.test(before) && ASCII_ALNUM.test(after))
        }
      } else if (run <= 3) {
        const beforeWs = before === "" || /\s/.test(before)
        const afterWs = after === "" || /\s/.test(after)
        const beforePunct = !beforeWs && UNICODE_PUNCT.test(before)
        const afterPunct = !afterWs && UNICODE_PUNCT.test(after)
        const afterCjk = !afterWs && CJK_CHAR.test(after)
        const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct)
        const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct || afterCjk)
        canOpen = leftFlanking && (!rightFlanking || beforePunct)
        canClose = rightFlanking && (!leftFlanking || afterPunct || afterCjk)
      }

      let rem = run
      if (canClose) {
        while (rem > 0) {
          let idx = stack.length - 1
          while (idx >= 0 && (stack[idx].char !== ch || (ch === "~" && stack[idx].len !== 2))) idx--
          if (idx < 0) break
          stack.length = idx + 1
          const top = stack[idx]
          const used = Math.min(top.len, rem)
          top.len -= used
          rem -= used
          if (top.len === 0) stack.pop()
        }
      }
      if (rem > 0 && canOpen && (ch === "~" ? rem === 2 : rem <= 3)) {
        stack.push({ char: ch, len: rem, endPos: i + run })
      }
      i += run
      continue
    }
    i++
  }

  if (fence) return block + (block.endsWith("\n") ? "" : "\n") + fence

  let out = block
  let hasCodeClose = false
  if (codeSpan && codeSpan.endPos < n) {
    out += (block.endsWith("`") ? " " : "") + "`".repeat(codeSpan.len)
    hasCodeClose = true
  }

  let trimEnd = out.length
  if (!hasCodeClose) {
    while (trimEnd > 0 && (out[trimEnd - 1] === " " || out[trimEnd - 1] === "\t")) trimEnd--
  }
  while (stack.length > 0 && stack[stack.length - 1].endPos >= trimEnd) stack.pop()
  if (stack.length === 0) return out

  let closing = ""
  for (let k = stack.length - 1; k >= 0; k--) closing += stack[k].char.repeat(stack[k].len)
  return trimEnd === out.length ? out + closing : out.slice(0, trimEnd) + closing + out.slice(trimEnd)
}

/** One block parsed: its mdast children. Plain single-line paragraphs (and simple non-nested `*`/`**` prose) skip `fromMarkdown`. */
export const parse = (block: string): RootContent[] => {
  if (!block) return []
  if (!block.includes("\n") && !block.includes("|") && !MAY_BE_BLOCK.test(block) && !OTHER_INLINE_META.test(block)) {
    const trimmed = block.replace(/^[ \t]+|[ \t]+$/g, "")
    if (!trimmed) return []
    if (!trimmed.includes("*")) return [{ type: "paragraph", children: [{ type: "text", value: trimmed }] }]
    const fast = parseSimpleStars(trimmed)
    if (fast) return [{ type: "paragraph", children: fast }]
  }
  return fromMarkdown(block, markdownOptions).children
}

/** The text under the marks: what a one-line preview or a menu row shows. */
export const plain = (text: string): string =>
  blocks(text)
    .map((b) => parse(b).map(flat).join(""))
    .filter(Boolean)
    .join(" ")
const flat = (n: Nodes): string => {
  switch (n.type) {
    case "text":
    case "inlineCode":
    case "code":
    case "html":
      return n.value
    case "image":
    case "imageReference":
      return n.alt ?? ""
    case "break":
      return "\n"
    case "thematicBreak":
    case "definition":
      return ""
    case "list":
    case "table":
    case "tableRow":
      return n.children.map(flat).join(" ")
    default:
      return "children" in n ? n.children.map(flat).join("") : ""
  }
}
