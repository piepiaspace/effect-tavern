// Fast-path and incremental Markdown parsers (single-line inline spans, fenced code blocks, flat lists, and GFM tables)
// plus streaming pending-syntax trimming. Every construct delegates ambiguous or complex edge cases back to
// `fromMarkdown` so the resulting mdast stays strictly equivalent to CommonMark + GFM + CJK-friendly.
import type { AlignType, Code, List, ListItem, PhrasingContent, RootContent, Table, TableCell, TableRow } from "mdast"
import { fromMarkdown, type Options } from "mdast-util-from-markdown"
import { detachString, FENCE, FENCE_CLOSE, MAY_BE_BLOCK } from "@effect-tavern/runtime/src/blocks.ts"
import { nextCodePoint, prevCodePoint } from "./markdown-blocks.ts"

const OTHER_INLINE_META = /[_\\[\]<>!&]|https?:|www\.|@/i
const INLINE_FAST_TRIGGER = /[*`~]/
const UNICODE_PUNCT = /[\p{P}\p{S}]/u
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/

/** Fast-path a single-line plain paragraph that contains only non-nested `**strong**`, `*emphasis*`, `` `code` ``, or
 *  `~~delete~~` spans. Returns `null` on any ambiguous case so `fromMarkdown` decides. */
const parseSimpleInline = (s: string): PhrasingContent[] | null => {
  const out: PhrasingContent[] = []
  let i = 0
  let textStart = 0
  const n = s.length
  while (i < n) {
    const code = s.charCodeAt(i)
    if (code === 42 /* * */) {
      let run = 1
      while (i + run < n && s.charCodeAt(i + run) === 42) run++
      if (run > 2) return null
      const openEnd = i + run
      const beforeOpen = prevCodePoint(s, i)
      const afterOpen = nextCodePoint(s, openEnd)
      if (afterOpen === "" || /\s/.test(afterOpen)) return null
      if (
        beforeOpen !== "" &&
        !/\s/.test(beforeOpen) &&
        !UNICODE_PUNCT.test(beforeOpen) &&
        UNICODE_PUNCT.test(afterOpen)
      )
        return null

      let j = openEnd
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 42) break
        if (c === 96 || c === 126) return null
        j++
      }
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
      continue
    }

    if (code === 96 /* ` */) {
      if (i + 1 < n && s.charCodeAt(i + 1) === 96) return null
      const openEnd = i + 1
      const j = s.indexOf("`", openEnd)
      if (j <= openEnd) return null
      if (j + 1 < n && s.charCodeAt(j + 1) === 96) return null
      if (s.charCodeAt(openEnd) === 32 && s.charCodeAt(j - 1) === 32) return null
      if (i > textStart) out.push({ type: "text", value: s.slice(textStart, i) })
      out.push({ type: "inlineCode", value: s.slice(openEnd, j) })
      i = j + 1
      textStart = i
      continue
    }

    if (code === 126 /* ~ */) {
      let run = 1
      while (i + run < n && s.charCodeAt(i + run) === 126) run++
      if (run === 1) {
        if (s.indexOf("~", i + 1) >= 0) return null
        i++
        continue
      }
      if (run !== 2) return null
      const openEnd = i + 2
      const afterOpen = nextCodePoint(s, openEnd)
      if (afterOpen === "" || /\s/.test(afterOpen)) return null
      let j = openEnd
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 126) break
        if (c === 42 || c === 96) return null
        j++
      }
      if (j >= n || j === openEnd) return null
      let closeRun = 0
      while (j + closeRun < n && s.charCodeAt(j + closeRun) === 126) closeRun++
      if (closeRun !== 2) return null
      const beforeClose = prevCodePoint(s, j)
      if (beforeClose === "" || /\s/.test(beforeClose)) return null
      if (i > textStart) out.push({ type: "text", value: s.slice(textStart, i) })
      out.push({ type: "delete", children: [{ type: "text", value: s.slice(openEnd, j) }] })
      i = j + 2
      textStart = i
      continue
    }

    i++
  }
  if (textStart < n) out.push({ type: "text", value: s.slice(textStart) })
  return out
}

export const parseInlineLine = (raw: string, options: Options): PhrasingContent[] => {
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/g, "")
  if (!trimmed) return []
  if (!OTHER_INLINE_META.test(trimmed)) {
    if (!INLINE_FAST_TRIGGER.test(trimmed)) return [{ type: "text", value: trimmed }]
    const fast = parseSimpleInline(trimmed)
    if (fast) return fast
  }
  const ns = fromMarkdown(trimmed, options).children
  if (ns.length === 1 && ns[0].type === "paragraph") return ns[0].children
  return [{ type: "text", value: trimmed }]
}

const FENCE_OPEN_FULL = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/

const parseSimpleFence = (block: string): RootContent[] | null => {
  const firstNl = block.indexOf("\n")
  const firstEnd =
    firstNl < 0 ? block.length : firstNl > 0 && block.charCodeAt(firstNl - 1) === 13 ? firstNl - 1 : firstNl
  const firstLine = block.slice(0, firstEnd)
  const m = FENCE_OPEN_FULL.exec(firstLine)
  if (!m) return null
  const indent = m[1].length
  const fence = m[2]
  const infoRaw = m[3]
  if (fence[0] === "`" && infoRaw.includes("`")) return null
  if (infoRaw.includes("\\") || infoRaw.includes("&")) return null

  const info = infoRaw.trim()
  let lang: string | null = null
  let meta: string | null = null
  if (info) {
    const sp = info.search(/[ \t]/)
    if (sp < 0) {
      lang = info
    } else {
      lang = info.slice(0, sp)
      const rest = info.slice(sp + 1).trim()
      meta = rest || null
    }
  }

  if (firstNl < 0) {
    const node: Code = { type: "code", lang, meta, value: "" }
    return [node]
  }

  const bodyLines: string[] = []
  let pos = firstNl + 1
  const n = block.length
  while (pos < n) {
    const nl = block.indexOf("\n", pos)
    const end = nl < 0 ? n : nl > pos && block.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    const line = block.slice(pos, end)
    const cm = FENCE.exec(line)?.slice(1).find(Boolean)
    if (cm && cm[0] === fence[0] && cm.length >= fence.length && FENCE_CLOSE.test(line)) {
      if (nl >= 0 && block.slice(nl + 1).trim().length > 0) return null
      break
    }
    if (indent > 0) {
      if (line.startsWith("\t")) return null
      let strip = 0
      while (strip < indent && strip < line.length && line.charCodeAt(strip) === 32) strip++
      bodyLines.push(strip > 0 ? line.slice(strip) : line)
    } else {
      bodyLines.push(line)
    }
    if (nl < 0) break
    pos = nl + 1
  }

  const node: Code = { type: "code", lang, meta, value: bodyLines.join("\n") }
  return [node]
}

export const TABLE_DELIM_LINE = /^ {0,3}\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)*[ \t]*:?-{1,}:?[ \t]*\|?[ \t]*$/
const TABLE_BLOCK_INTERRUPT = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3}|~{3}|(?:[-*+]|\d{1,9}[.)])[ \t])/

export const splitTableRow = (line: string): string[] | null => {
  if (line.includes("`") && line.includes("|")) {
    let inTick = false
    for (let i = 0; i < line.length; i++) {
      const c = line.charCodeAt(i)
      if (c === 96) inTick = !inTick
      else if (c === 124 && inTick) return null
    }
  }
  let start = 0
  let end = line.length
  while (start < end && (line.charCodeAt(start) === 32 || line.charCodeAt(start) === 9)) start++
  while (end > start && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end--
  if (start < end && line.charCodeAt(start) === 124) start++
  if (end > start && line.charCodeAt(end - 1) === 124) {
    let slashes = 0
    while (end - 2 - slashes >= start && line.charCodeAt(end - 2 - slashes) === 92) slashes++
    if (slashes % 2 === 0) end--
  }
  const cells: string[] = []
  let cellStart = start
  let escaped = false
  for (let i = start; i < end; i++) {
    if (line.charCodeAt(i) === 124) {
      let slashes = 0
      while (i - 1 - slashes >= cellStart && line.charCodeAt(i - 1 - slashes) === 92) slashes++
      if (slashes % 2 === 1) {
        escaped = true
        continue
      }
      const raw = line.slice(cellStart, i)
      cells.push(escaped ? raw.replace(/\\\|/g, "|") : raw)
      cellStart = i + 1
      escaped = false
    }
  }
  const lastRaw = line.slice(cellStart, end)
  cells.push(escaped ? lastRaw.replace(/\\\|/g, "|") : lastRaw)
  return cells
}

interface TableCacheEntry {
  headerKey: string
  align: AlignType[]
  headerRow: TableRow
  rowsRaw: string[]
  rowsAst: TableRow[]
  cellCache: Map<string, TableCell>
}

const TABLE_CACHE_MAX = 4
const tableCache: TableCacheEntry[] = []

const buildTableCell = (raw: string, cellCache: Map<string, TableCell>, options: Options): TableCell => {
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/g, "")
  const cached = cellCache.get(trimmed)
  if (cached) return cached
  const cell: TableCell = { type: "tableCell", children: parseInlineLine(trimmed, options) }
  if (trimmed.length <= 256) {
    if (cellCache.size >= 128) cellCache.clear()
    cellCache.set(trimmed, cell)
  }
  return cell
}

const buildTableRow = (
  line: string,
  colCount: number,
  cellCache: Map<string, TableCell>,
  options: Options,
): TableRow | null => {
  const parts = splitTableRow(line)
  if (!parts) return null
  const children: TableCell[] = []
  for (let c = 0; c < colCount; c++) {
    children.push(buildTableCell(parts[c] ?? "", cellCache, options))
  }
  return { type: "tableRow", children }
}

const parseSimpleTable = (block: string, options: Options): RootContent[] | null => {
  if (block.includes("<")) return null
  const nl0 = block.indexOf("\n")
  if (nl0 < 0) return null
  const nl1 = block.indexOf("\n", nl0 + 1)
  const line0 = block.slice(0, nl0 > 0 && block.charCodeAt(nl0 - 1) === 13 ? nl0 - 1 : nl0)
  const line1End = nl1 < 0 ? block.length : nl1 > nl0 + 1 && block.charCodeAt(nl1 - 1) === 13 ? nl1 - 1 : nl1
  const line1 = block.slice(nl0 + 1, line1End)
  if (!TABLE_DELIM_LINE.test(line1) || (!line0.includes("|") && !line1.includes("|"))) return null

  const headerKey = `${line0}\n${line1}`
  const entryIdx = tableCache.findIndex((e) => e.headerKey === headerKey)
  let entry: TableCacheEntry

  if (entryIdx >= 0) {
    entry = tableCache[entryIdx]
    if (entryIdx > 0) {
      tableCache.splice(entryIdx, 1)
      tableCache.unshift(entry)
    }
  } else {
    const delimParts = splitTableRow(line1)
    const headParts = splitTableRow(line0)
    if (!delimParts || !headParts || delimParts.length !== headParts.length || delimParts.length === 0) return null
    const align: AlignType[] = []
    for (const part of delimParts) {
      const t = part.trim()
      if (!/^:?-{1,}:?$/.test(t)) return null
      const left = t.startsWith(":")
      const right = t.endsWith(":")
      align.push(left && right ? "center" : left ? "left" : right ? "right" : null)
    }
    const cellCache = new Map<string, TableCell>()
    const headerRow: TableRow = {
      type: "tableRow",
      children: headParts.map((h) => buildTableCell(h, cellCache, options)),
    }
    entry = { headerKey, align, headerRow, rowsRaw: [], rowsAst: [], cellCache }
    tableCache.unshift(entry)
    if (tableCache.length > TABLE_CACHE_MAX) tableCache.pop()
  }

  const colCount = entry.align.length
  const nextRaw: string[] = []
  const nextAst: TableRow[] = []
  if (nl1 >= 0) {
    let pos = nl1 + 1
    const n = block.length
    let rowIndex = 0
    while (pos <= n) {
      const nl = block.indexOf("\n", pos)
      const end = nl < 0 ? n : nl > pos && block.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
      const line = block.slice(pos, end)
      if (!line.trim()) {
        if (nl < 0) break
        return null
      }
      if (TABLE_BLOCK_INTERRUPT.test(line) || THEMATIC_BREAK.test(line)) return null
      if (rowIndex < entry.rowsRaw.length && entry.rowsRaw[rowIndex] === line) {
        nextRaw.push(entry.rowsRaw[rowIndex])
        nextAst.push(entry.rowsAst[rowIndex])
      } else {
        const row = buildTableRow(line, colCount, entry.cellCache, options)
        if (!row) return null
        nextRaw.push(detachString(line))
        nextAst.push(row)
      }
      rowIndex++
      if (nl < 0) break
      pos = nl + 1
    }
  }
  entry.rowsRaw = nextRaw
  entry.rowsAst = nextAst
  const table: Table = { type: "table", align: entry.align, children: [entry.headerRow, ...nextAst] }
  return [table]
}

const FLAT_LIST_UNORDERED = /^([-*+])(?: (.*))?$/
const FLAT_LIST_ORDERED = /^(\d{1,9})([.)])(?: (.*))?$/

interface ListCacheEntry {
  ordered: boolean
  marker: string
  start: number | null
  itemsRaw: string[]
  itemsAst: ListItem[]
}

const LIST_CACHE_MAX = 4
const listCache: ListCacheEntry[] = []

const parseSimpleList = (block: string, options: Options): RootContent[] | null => {
  if (block.includes("<")) return null
  const nl0 = block.indexOf("\n")
  if (nl0 < 0) return null
  const firstLine = block.slice(0, nl0 > 0 && block.charCodeAt(nl0 - 1) === 13 ? nl0 - 1 : nl0)
  let ordered = false
  let marker = ""
  let start: number | null = null

  const u0 = FLAT_LIST_UNORDERED.exec(firstLine)
  if (u0) {
    if (THEMATIC_BREAK.test(firstLine)) return null
    marker = u0[1]
  } else {
    const o0 = FLAT_LIST_ORDERED.exec(firstLine)
    if (!o0) return null
    ordered = true
    start = Number(o0[1])
    marker = o0[2]
  }

  const entryIdx = listCache.findIndex(
    (e) => e.ordered === ordered && e.marker === marker && e.start === start && e.itemsRaw[0] === firstLine,
  )
  let entry: ListCacheEntry | undefined
  if (entryIdx >= 0) {
    entry = listCache[entryIdx]
    if (entryIdx > 0) {
      listCache.splice(entryIdx, 1)
      listCache.unshift(entry)
    }
  }

  const nextRaw: string[] = []
  const nextAst: ListItem[] = []
  let pos = 0
  const n = block.length
  let idx = 0
  while (pos <= n) {
    const nl = block.indexOf("\n", pos)
    const end = nl < 0 ? n : nl > pos && block.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    const line = block.slice(pos, end)
    if (!line.trim()) {
      if (nl < 0) break
      return null
    }
    if (entry && idx < entry.itemsRaw.length && entry.itemsRaw[idx] === line) {
      nextRaw.push(entry.itemsRaw[idx])
      nextAst.push(entry.itemsAst[idx])
    } else {
      let body: string
      if (ordered) {
        const m = FLAT_LIST_ORDERED.exec(line)
        if (!m || m[2] !== marker) return null
        body = m[3] ?? ""
      } else {
        const m = FLAT_LIST_UNORDERED.exec(line)
        if (!m || m[1] !== marker || THEMATIC_BREAK.test(line)) return null
        body = m[2] ?? ""
      }
      const trimmedBody = body.trim()
      if (!trimmedBody) {
        nextRaw.push(detachString(line))
        nextAst.push({ type: "listItem", spread: false, checked: null, children: [] })
      } else {
        if (MAY_BE_BLOCK.test(body) || /^\[[ xX]\](?:[ \t]|$)/.test(body)) return null
        const children = parseInlineLine(body, options)
        nextRaw.push(detachString(line))
        nextAst.push({
          type: "listItem",
          spread: false,
          checked: null,
          children: [{ type: "paragraph", children }],
        })
      }
    }
    idx++
    if (nl < 0) break
    pos = nl + 1
  }

  if (entry) {
    entry.itemsRaw = nextRaw
    entry.itemsAst = nextAst
  } else {
    listCache.unshift({ ordered, marker, start, itemsRaw: nextRaw, itemsAst: nextAst })
    if (listCache.length > LIST_CACHE_MAX) listCache.pop()
  }

  const list: List = { type: "list", ordered, start, spread: false, children: nextAst }
  return [list]
}

/** Try all fast-path / incremental block parsers before falling back to `fromMarkdown`. */
export const parseFastBlock = (block: string, options: Options): RootContent[] | null => {
  if (!block.includes("\n")) {
    if (!block.includes("|") && !MAY_BE_BLOCK.test(block) && !OTHER_INLINE_META.test(block)) {
      const trimmed = block.replace(/^[ \t]+|[ \t]+$/g, "")
      if (!trimmed) return []
      if (!INLINE_FAST_TRIGGER.test(trimmed))
        return [{ type: "paragraph", children: [{ type: "text", value: trimmed }] }]
      const fast = parseSimpleInline(trimmed)
      if (fast) return [{ type: "paragraph", children: fast }]
    }
    return null
  }
  const c0 = block.charCodeAt(0)
  if (c0 === 96 /* ` */ || c0 === 126 /* ~ */ || c0 === 32 /* space */) {
    const fenced = parseSimpleFence(block)
    if (fenced) return fenced
  }
  if (block.includes("|")) {
    const table = parseSimpleTable(block, options)
    if (table) return table
  }
  if (c0 === 45 || c0 === 42 || c0 === 43 || (c0 >= 49 && c0 <= 57)) {
    const list = parseSimpleList(block, options)
    if (list) return list
  }
  return null
}
