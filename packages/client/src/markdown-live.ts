// Live streaming Markdown helpers: hold back undecided trailing syntax (`trimPendingWith`) and promote a streaming
// pipe header line into a header-only table before the delimiter row arrives (`promoteOpenTable`).
import type { RootContent, Table } from "mdast"
import type { Options } from "mdast-util-from-markdown"
import { FENCE, FENCE_CLOSE } from "@effect-tavern/runtime/src/blocks.ts"
import { parseInlineLine, splitTableRow } from "./markdown-fast.ts"

const UNICODE_PUNCT = /[\p{P}\p{S}]/u
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const PENDING_FENCE_OPEN = /^ {0,3}(?:`{3,}[^`\n]*|~{3,}[^\n]*)$/
const PENDING_FENCE_CLOSE_PREFIX = /^ {0,3}([`~]+)[ \t]*$/
const OPEN_TABLE_HEADER_LINE = /^ {0,3}\|[^|\n]+\|/

const isPendingLineMarks = (line: string): boolean => {
  let i = 0
  let hasToken = false
  const len = line.length
  while (i < len) {
    const ch = line.charCodeAt(i)
    if (ch === 32 /*   */ || ch === 9 /* \t */) {
      i++
      continue
    }
    if (
      ch === 62 /* > */ ||
      ch === 35 /* # */ ||
      ch === 42 /* * */ ||
      ch === 43 /* + */ ||
      ch === 95 /* _ */ ||
      ch === 126 /* ~ */ ||
      ch === 96 /* ` */ ||
      ch === 124 /* | */ ||
      ch === 45 /* - */
    ) {
      hasToken = true
      i++
      continue
    }
    if (ch >= 48 /* 0 */ && ch <= 57 /* 9 */) {
      const start = i
      while (i < len) {
        const d = line.charCodeAt(i)
        if (d < 48 || d > 57) break
        i++
      }
      if (i - start > 9) return false
      if (i < len) {
        const next = line.charCodeAt(i)
        if (next === 46 /* . */ || next === 41 /* ) */) i++
      }
      hasToken = true
      continue
    }
    return false
  }
  return hasToken
}

/** Hold back trailing undecided syntax at the streaming edge so raw punctuation does not flash before `mend()`. */
export const trimPendingWith = (block: string, mendFn: (s: string) => string): string => {
  if (!block) return block
  const firstNl = block.indexOf("\n")
  const firstLine =
    firstNl < 0 ? block : block.slice(0, firstNl > 0 && block.charCodeAt(firstNl - 1) === 13 ? firstNl - 1 : firstNl)
  const openFenceMatch = FENCE.exec(firstLine)?.slice(1).find(Boolean)
  if (openFenceMatch) {
    if (firstNl < 0) return ""
    let closed = false
    let pos = firstNl + 1
    while (pos <= block.length) {
      const nl = block.indexOf("\n", pos)
      const end = nl < 0 ? block.length : nl > pos && block.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
      const line = block.slice(pos, end)
      const m = FENCE.exec(line)?.slice(1).find(Boolean)
      if (m && m[0] === openFenceMatch[0] && m.length >= openFenceMatch.length && FENCE_CLOSE.test(line)) {
        closed = true
        break
      }
      if (nl < 0) break
      pos = nl + 1
    }
    if (!closed) {
      const lastNl = block.lastIndexOf("\n")
      const tail = block.slice(lastNl + 1)
      const pm = PENDING_FENCE_CLOSE_PREFIX.exec(tail)
      if (pm && pm[1][0] === openFenceMatch[0] && pm[1].length < openFenceMatch.length) {
        return block.slice(0, lastNl)
      }
      return block
    }
  }

  const lastNl = block.lastIndexOf("\n")
  const lineStart = lastNl + 1
  const lastLine = block.slice(lineStart)
  if (lastLine.length > 0 && (isPendingLineMarks(lastLine) || PENDING_FENCE_OPEN.test(lastLine))) {
    return lastNl < 0 ? "" : block.slice(0, lastNl)
  }

  if (block.endsWith("</")) return block.slice(0, -2)

  const end = block.length
  const lastCh = block.charCodeAt(end - 1)
  if (lastCh === 91 /* [ */) {
    if (end >= 2 && block.charCodeAt(end - 2) === 33 /* ! */) return block.slice(0, end - 2)
    return block.slice(0, end - 1)
  }
  if (lastCh === 42 /* * */ || lastCh === 95 /* _ */ || lastCh === 126 /* ~ */ || lastCh === 96 /* ` */) {
    let runStart = end - 1
    while (runStart > lineStart && block.charCodeAt(runStart - 1) === lastCh) runStart--
    const runLen = end - runStart
    if (runLen <= 3) {
      const without = block.slice(0, runStart)
      const before = runStart > lineStart ? block[runStart - 1] : ""
      if (before === "" || /\s/.test(before) || UNICODE_PUNCT.test(before) || CJK_CHAR.test(before)) {
        if (mendFn(without) === without) return without
      }
    }
  }
  return block
}

/** Promote a streaming pipe header line (`| A | B |`) into a header-only table before the delimiter row arrives. */
export const promoteOpenTable = (prepared: string, options: Options): RootContent[] | null => {
  if (!prepared || prepared.includes("\n") || prepared.includes("<") || !OPEN_TABLE_HEADER_LINE.test(prepared)) {
    return null
  }
  const parts = splitTableRow(prepared)
  if (!parts || parts.length < 2) return null
  const table: Table = {
    type: "table",
    align: parts.map(() => null),
    children: [
      {
        type: "tableRow",
        children: parts.map((p) => ({ type: "tableCell", children: parseInlineLine(p, options) })),
      },
    ],
  }
  return [table]
}
