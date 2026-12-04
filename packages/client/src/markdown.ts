// The prose as Markdown, one block at a time. The narrator (and a card's opening) writes the GFM subset the
// AI-RP ecosystem writes: `**` and `*` for the two voices (which is which is the card's convention, not ours),
// headings, lists, quotes, tables, fences, `---` for a scene cut. A turn is split into blocks at blank lines, as
// the reader has always been, so a finished block parses once and only the block being written re-parses per frame
// (streamdown's split; a fence keeps its blank lines). Three deviations from CommonMark, each a defect in a story:
// indented code is off (a line indented by spaces or a tab is a paragraph; SillyTavern renders such an opening as a
// code block), raw HTML is text (prose is the narrator's channel and is read back to the model; a status bar in HTML
// belongs to products, never here), and an image is its alt text (a model's URL is a tracker). The block in flight
// is mended first (remend, streamdown's): an unclosed `**` is closed on the display tree, never in the text.
import type { Nodes, PhrasingContent, RootContent } from "mdast"
import remarkCjkFriendly from "remark-cjk-friendly" // CommonMark's flanking rules fail beside CJK punctuation (**“对吧？”**她): fixed
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remend from "remend"
import { unified } from "unified"

export type { PhrasingContent, RootContent }

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly).freeze()
// micromark's own switch for a construct: no indented code (the fenced kind stays)
const extensions = processor.data("micromarkExtensions") as unknown[]
extensions.push({ disable: { null: ["codeIndented"] } })

// a fence opens on a run of three or more backticks (then no backtick on the line: ```a``` is inline code) or tildes
const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/
// Any line that could start a non-paragraph CommonMark/GFM block (heading, blockquote, list, thematic break,
// setext underline, HTML block, link/footnote definition, or fence). When no line in a multi-line cut matches
// and there is no table pipe, CommonMark/GFM guarantees every line is a plain paragraph — skipping the pre-parse.
const MAY_BE_BLOCK =
  /^[ \t]*(?:[#>~`<[]|[-*+](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|\d+[.)](?:[ \t]|$)|[=-]+[ \t]*$)/
// Characters or tokens (other than `*`) that can trigger inline Markdown, HTML, entities, escapes, or GFM autolinks.
const OTHER_INLINE_META = /[_`~\\[\]<>!&]|https?:|www\.|@/i
const ASCII_ALNUM = /[A-Za-z0-9]/
const ASCII_PUNCT = /[!"#$%&'()+,\-./:;<=>?@^`{|}~]/

/** Fast-path a single-line plain paragraph that contains only non-nested `**strong**` / `*emphasis*` spans.
 *  Returns `null` on any ambiguous case (3+ `*`, nesting, flanking edge cases, unclosed marks) so `unified` decides. */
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
    if (run > 2) return null // *** or longer: let unified handle nesting/rules
    const openEnd = i + run
    if (openEnd >= n || /\s/.test(s[openEnd])) return null
    if (i > 0 && ASCII_PUNCT.test(s[openEnd]) && ASCII_ALNUM.test(s[i - 1])) return null

    // Find the matching closing run of the same length, rejecting any `*` inside (no nesting).
    let j = openEnd
    while (j < n && s.charCodeAt(j) !== 42) j++
    if (j >= n || j === openEnd) return null
    let closeRun = 0
    while (j + closeRun < n && s.charCodeAt(j + closeRun) === 42) closeRun++
    if (closeRun !== run) return null
    if (/\s/.test(s[j - 1])) return null
    const closeEnd = j + closeRun
    if (closeEnd < n && ASCII_PUNCT.test(s[j - 1]) && ASCII_ALNUM.test(s[closeEnd])) return null

    if (i > textStart) out.push({ type: "text", value: s.slice(textStart, i) })
    const inner: PhrasingContent[] = [{ type: "text", value: s.slice(openEnd, j) }]
    out.push(run === 2 ? { type: "strong", children: inner } : { type: "emphasis", children: inner })
    i = closeEnd
    textStart = closeEnd
  }
  if (textStart < n) out.push({ type: "text", value: s.slice(textStart) })
  return out
}

/** A cut's lines as paragraphs: prose written one newline per paragraph (a SillyTavern card, a web-novel model) reads
 *  with the same gap as prose written with blank lines, so a text mixing the two is not two densities. Only a cut that
 *  is paragraphs alone is split (a list, a table, a quote, a setext heading keep their lines), and a hard break (two
 *  trailing spaces or a backslash) stays the tight line, for verse. */
const lines = (cut: string): string[] => {
  if (!cut.includes("\n")) return [cut]
  const plainParagraphs =
    !cut.includes("|") && cut.split("\n").every((l) => !MAY_BE_BLOCK.test(l))
      ? true
      : parse(cut).every((n) => n.type === "paragraph")
  return plainParagraphs ? cut.split(/(?<! {2}|\\)\n/) : [cut]
}

/** A turn's text as blocks: cut at blank lines, and a cut of plain prose at each newline (`lines`), except inside a
 *  fence, which keeps its blank lines and closes at a run of its own character at least as long. */
export const blocks = (text: string): string[] => {
  const out: string[] = []
  let cur: string[] = []
  let fence: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const m = FENCE.exec(line)?.slice(1).find(Boolean)
    if (fence) {
      cur.push(line)
      if (m && m[0] === fence[0] && m.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(line)) fence = undefined
      continue
    }
    if (!line.trim()) {
      if (cur.length) out.push(...lines(cur.join("\n")))
      cur = []
      continue
    }
    if (m) fence = m
    cur.push(line)
  }
  if (cur.length) out.push(...lines(cur.join("\n")))
  return out
}

/** The block still being written, its unclosed marks closed for display (the text itself is never changed): the
 *  same string back when nothing is open, so a memo over it holds. */
export const mend = (block: string): string =>
  remend(block, { links: false, images: false, inlineKatex: false, katex: false })

/** One block parsed: its mdast children. Plain single-line paragraphs (and simple non-nested `*`/`**` prose) skip unified. */
export const parse = (block: string): RootContent[] => {
  if (!block) return []
  if (!block.includes("\n") && !block.includes("|") && !MAY_BE_BLOCK.test(block) && !OTHER_INLINE_META.test(block)) {
    const trimmed = block.replace(/^[ \t]+|[ \t]+$/g, "")
    if (!trimmed) return []
    if (!trimmed.includes("*")) return [{ type: "paragraph", children: [{ type: "text", value: trimmed }] }]
    const fast = parseSimpleStars(trimmed)
    if (fast) return [{ type: "paragraph", children: fast }]
  }
  return processor.parse(block).children
}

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
      const rest = text.slice(i)
      const fence = /^(?:`{3,}|~{3,})[^\n]*/.exec(rest)
      if (fence) {
        i += fence[0].length
        atLineStart = false
        continue
      }
      if (/^(?:[-*_][ \t]*){3,}(?:\r?\n|$)/.test(rest)) {
        const nl = text.indexOf("\n", i)
        i = nl < 0 ? n : nl + 1
        continue
      }
      const prefix = /^(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/.exec(rest)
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
