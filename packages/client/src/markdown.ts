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
import { blocks, excerpt, FENCE, FENCE_CLOSE, MAY_BE_BLOCK } from "./markdown-blocks.ts"

export { blocks, excerpt }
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

const MEND_THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const MEND_QUOTE = />[ \t]?/y
const MEND_HEADING = /#{1,6}[ \t]+/y
const MEND_LIST = /(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/y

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
        i = nl < 0 ? n : nl + 1
        continue
      }
      while (i < lineEnd && (block[i] === " " || block[i] === "\t")) i++
      if (i < lineEnd && MEND_THEMATIC_BREAK.test(block.slice(i, lineEnd))) {
        stack.length = 0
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
        i += h[0].length
      } else {
        MEND_LIST.lastIndex = i
        const l = MEND_LIST.exec(block)
        if (l && i + l[0].length <= lineEnd) {
          stack.length = 0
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
    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 1
      while (i + run < n && block[i + run] === ch) run++
      const before = i > 0 ? block[i - 1] : ""
      const after = i + run < n ? block[i + run] : ""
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
        const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct)
        const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct)
        canOpen = leftFlanking && (!rightFlanking || beforePunct)
        canClose = rightFlanking && (!leftFlanking || afterPunct)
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
