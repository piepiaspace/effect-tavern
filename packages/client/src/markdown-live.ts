// Live streaming Markdown helpers: hold back undecided trailing syntax (`trimPendingWith`) and promote a streaming
// pipe header line into a header-only table before the delimiter row arrives (`promoteOpenTable`).
import type { RootContent, Table } from "mdast"
import type { Options } from "mdast-util-from-markdown"
import { FENCE, FENCE_CLOSE } from "@effect-tavern/runtime/src/blocks.ts"
import { parseInlineLine, splitTableRow, TABLE_DELIM_LINE } from "./markdown-fast.ts"

const UNICODE_PUNCT = /[\p{P}\p{S}]/u
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
/** Quote and list markers a line opens with; what follows them is judged as a line of its own. */
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t]))*[ \t]*/
const PENDING_HEADING = /^#{1,6}[ \t]*$/
const PENDING_UNORDERED = /^(?:(?:-[ \t]*)+|(?:\*[ \t]*)+|(?:_[ \t]*)+|\+[ \t]*)$/
const PENDING_ORDERED = /^\d{1,9}[.)]?[ \t]*$/
const PENDING_FENCE_PREFIX = /^(?:`{1,2}|~{1,2})[ \t]*$/
const PENDING_PIPE = /^\|[ \t]*$/
const PENDING_FENCE_OPEN = /^ {0,3}(?:`{3,}[^`\n]*|~{3,}[^\n]*)$/
const PENDING_FENCE_CLOSE_PREFIX = /^ {0,3}([`~]+)[ \t]*$/
const OPEN_TABLE_HEADER_LINE = /^ {0,3}\|[^|\n]+\|/
const TABLE_DELIM_PREFIX = /^ {0,3}[|:-][|: \t-]*$/
const TABLE_DELIM_CELL = /^:?-{1,}:?$/
const TABLE_DELIM_PARTIAL_CELL = /^(?::?|:?-+:?)$/

const isPendingBlockPrefix = (line: string): boolean => {
  const prefix = CONTAINER_PREFIX.exec(line)![0]
  const rest = line.slice(prefix.length)
  if (!rest) return prefix.trim() !== ""
  return (
    PENDING_HEADING.test(rest) ||
    PENDING_UNORDERED.test(rest) ||
    PENDING_ORDERED.test(rest) ||
    PENDING_FENCE_PREFIX.test(rest) ||
    PENDING_PIPE.test(rest)
  )
}

const openTableHeaderParts = (line: string): string[] | null => {
  if (!line || line.includes("<") || !OPEN_TABLE_HEADER_LINE.test(line)) return null
  const parts = splitTableRow(line)
  return parts && parts.length >= 2 ? parts : null
}

const isCompleteTableDelimiter = (line: string, expectedCols: number): boolean => {
  if (!TABLE_DELIM_LINE.test(line)) return false
  const parts = splitTableRow(line)
  return !!parts && parts.length === expectedCols && parts.every((p) => TABLE_DELIM_CELL.test(p.trim()))
}

const isPartialTableDelimiter = (line: string, expectedCols: number): boolean => {
  if (!TABLE_DELIM_PREFIX.test(line)) return false
  if (isCompleteTableDelimiter(line, expectedCols)) return false
  const parts = splitTableRow(line)
  if (!parts || parts.length > expectedCols) return false
  for (let i = 0; i < parts.length - 1; i++) {
    if (!TABLE_DELIM_CELL.test(parts[i].trim())) return false
  }
  return TABLE_DELIM_PARTIAL_CELL.test(parts[parts.length - 1].trim())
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
  if (firstNl >= 0 && firstNl === lastNl) {
    const headerParts = openTableHeaderParts(firstLine)
    if (headerParts && (lastLine.trim() === "" || isPartialTableDelimiter(lastLine, headerParts.length))) {
      return firstLine
    }
  }
  if (lastLine.length > 0 && (isPendingBlockPrefix(lastLine) || PENDING_FENCE_OPEN.test(lastLine))) {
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
  if (!prepared || prepared.includes("<")) return null
  const firstNl = prepared.indexOf("\n")
  let headerLine = prepared
  let trailingLine: string | null = null
  if (firstNl >= 0) {
    if (prepared.indexOf("\n", firstNl + 1) >= 0) return null
    headerLine = prepared.slice(0, firstNl > 0 && prepared.charCodeAt(firstNl - 1) === 13 ? firstNl - 1 : firstNl)
    trailingLine = prepared.slice(firstNl + 1)
  }
  const parts = openTableHeaderParts(headerLine)
  if (!parts) return null
  if (trailingLine !== null && trailingLine.trim() !== "" && !isPartialTableDelimiter(trailingLine, parts.length)) {
    return null
  }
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
