// Incremental inline Markdown parser with bounded prefix caches for streaming paragraphs and headings.
// Reuses immutable committed `PhrasingContent` AST node references across streaming frames while delegating
// ambiguous, nested, or unsupported active tails back to `fromMarkdown`.
import type { Heading, PhrasingContent, RootContent } from "mdast"
import { fromMarkdown, type Options } from "mdast-util-from-markdown"
import { detachString, MAY_BE_BLOCK } from "@effect-tavern/runtime/src/blocks.ts"
import { nextCodePoint, prevCodePoint } from "./markdown-blocks.ts"

const INLINE_HARD_UNSAFE = /[\\<>&\r]|!\[/
const INLINE_TRIGGER = /[*_`~[\n@]|https?:|www\./i
const SIMPLE_LINK_URL = /^[A-Za-z0-9:/?#@!$'*,;=._~+-]+$/
const UNICODE_PUNCT = /[\p{P}\p{S}]/u
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const HEADING_LINE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const PARA_INTERRUPT =
  /^[ \t]*(?:#{1,6}(?:[ \t]|$)|>|`{3}|~{3}|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:[-*+]|1[.)])[ \t]|<|[=-]+[ \t]*$)/

const isWs = (ch: string): boolean => ch === "" || /\s/.test(ch)

/** Normalize CommonMark soft line breaks inside a plain text run; returns `null` on hard breaks (`  \n`). */
const normalizeSoftBreaks = (raw: string): string | null => {
  if (!raw.includes("\n")) return raw
  let out = ""
  let segStart = 0
  const n = raw.length
  for (let i = 0; i < n; i++) {
    if (raw.charCodeAt(i) !== 10 /* \n */) continue
    let trimBefore = i
    if (trimBefore > segStart && raw.charCodeAt(trimBefore - 1) === 32) {
      if (trimBefore - 2 >= segStart && raw.charCodeAt(trimBefore - 2) === 32) return null
      trimBefore--
    }
    out += raw.slice(segStart, trimBefore) + "\n"
    let next = i + 1
    while (next < n && (raw.charCodeAt(next) === 32 || raw.charCodeAt(next) === 9)) next++
    segStart = next
    i = next - 1
  }
  if (segStart < n) out += raw.slice(segStart)
  return out
}

export const detachPhrasing = (node: PhrasingContent): PhrasingContent => {
  switch (node.type) {
    case "text":
      return { type: "text", value: detachString(node.value) }
    case "inlineCode":
      return { type: "inlineCode", value: detachString(node.value) }
    case "strong":
    case "emphasis":
    case "delete":
      return { type: node.type, children: node.children.map(detachPhrasing) }
    case "link":
      return {
        type: "link",
        title: node.title ? detachString(node.title) : null,
        url: detachString(node.url),
        children: node.children.map(detachPhrasing),
      }
    default:
      return node
  }
}

const startsBareAutolink = (s: string, i: number): boolean => {
  const c = s.charCodeAt(i)
  if (c === 64 /* @ */) return true
  if (c === 104 || c === 72 /* h/H */) {
    const sub = s.slice(i, i + 8).toLowerCase()
    return sub.startsWith("http://") || sub.startsWith("https://")
  }
  if (c === 119 || c === 87 /* w/W */) {
    return s.slice(i, i + 4).toLowerCase() === "www."
  }
  return false
}

interface InlineScanResult {
  nodes: PhrasingContent[]
  commitEnd: number
  commitCount: number
}

/** Incrementally scan inline Markdown from `startIndex`, reusing immutable `prefixNodes` before `startIndex`.
 *  Returns `null` on any ambiguous, nested, or unsupported syntax so `fromMarkdown` decides. */
export const scanInline = (
  s: string,
  startIndex: number,
  prefixNodes: readonly PhrasingContent[],
): InlineScanResult | null => {
  const n = s.length
  const out: PhrasingContent[] = prefixNodes.length ? prefixNodes.slice() : []
  let commitEnd = startIndex
  let commitCount = out.length
  let hasPendingTilde = false

  if (startIndex < n) {
    const tail = startIndex === 0 ? s : s.slice(startIndex)
    if (INLINE_HARD_UNSAFE.test(tail)) return null
    if (!INLINE_TRIGGER.test(tail)) {
      out.push({ type: "text", value: tail })
      return { nodes: out, commitEnd, commitCount }
    }
  }

  let i = startIndex
  let textStart = startIndex

  const flushText = (end: number): boolean => {
    if (end <= textStart) return true
    const normalized = normalizeSoftBreaks(s.slice(textStart, end))
    if (normalized === null) return false
    if (normalized.length > 0) out.push({ type: "text", value: normalized })
    return true
  }

  while (i < n) {
    const code = s.charCodeAt(i)

    if (code === 64 /* @ */ || code === 104 || code === 72 || code === 119 || code === 87) {
      if (startsBareAutolink(s, i)) return null
      i++
      continue
    }

    if (code === 42 /* * */) {
      let run = 1
      while (i + run < n && s.charCodeAt(i + run) === 42) run++
      if (run > 2) return null
      const openEnd = i + run
      const beforeOpen = prevCodePoint(s, i)
      const afterOpen = nextCodePoint(s, openEnd)
      const beforeWs = isWs(beforeOpen)
      const afterWs = isWs(afterOpen)
      if (afterWs) {
        if (beforeWs) {
          i = openEnd
          continue
        }
        return null
      }
      const beforePunct = !beforeWs && UNICODE_PUNCT.test(beforeOpen)
      const beforeCjk = !beforeWs && CJK_CHAR.test(beforeOpen)
      if (UNICODE_PUNCT.test(afterOpen) && !beforeWs && !beforePunct && !beforeCjk) return null

      let j = openEnd
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 42) break
        if (c === 96 || c === 126 || c === 95 || c === 91) return null
        if ((c === 64 || c === 104 || c === 72 || c === 119 || c === 87) && startsBareAutolink(s, j)) return null
        j++
      }
      if (j >= n || j === openEnd) return null
      let closeRun = 0
      while (j + closeRun < n && s.charCodeAt(j + closeRun) === 42) closeRun++
      if (closeRun !== run) return null
      const closeEnd = j + closeRun
      const beforeClose = prevCodePoint(s, j)
      const afterClose = nextCodePoint(s, closeEnd)
      const beforeCloseWs = isWs(beforeClose)
      if (beforeCloseWs) return null
      const afterCloseWs = isWs(afterClose)
      const afterClosePunct = !afterCloseWs && UNICODE_PUNCT.test(afterClose)
      const afterCloseCjk = !afterCloseWs && CJK_CHAR.test(afterClose)
      if (UNICODE_PUNCT.test(beforeClose) && !afterCloseWs && !afterClosePunct && !afterCloseCjk) return null

      const innerText = normalizeSoftBreaks(s.slice(openEnd, j))
      if (innerText === null) return null
      if (!flushText(i)) return null
      const inner: PhrasingContent[] = [{ type: "text", value: innerText }]
      out.push(run === 2 ? { type: "strong", children: inner } : { type: "emphasis", children: inner })
      i = closeEnd
      textStart = closeEnd
      if (closeEnd < n && !hasPendingTilde) {
        commitEnd = closeEnd
        commitCount = out.length
      }
      continue
    }

    if (code === 95 /* _ */) {
      let run = 1
      while (i + run < n && s.charCodeAt(i + run) === 95) run++
      if (run > 2) return null
      const openEnd = i + run
      const beforeOpen = prevCodePoint(s, i)
      const afterOpen = nextCodePoint(s, openEnd)
      const beforeWs = isWs(beforeOpen)
      const afterWs = isWs(afterOpen)
      const beforePunct = !beforeWs && UNICODE_PUNCT.test(beforeOpen)
      const canOpen = (beforeWs || beforePunct) && !afterWs
      if (!canOpen) {
        i = openEnd
        continue
      }

      let j = openEnd
      let matched = false
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 95) {
          let closeRun = 0
          while (j + closeRun < n && s.charCodeAt(j + closeRun) === 95) closeRun++
          const closeEnd = j + closeRun
          const beforeClose = prevCodePoint(s, j)
          const afterClose = nextCodePoint(s, closeEnd)
          const beforeCloseWs = isWs(beforeClose)
          const afterCloseWs = isWs(afterClose)
          const beforeClosePunct = !beforeCloseWs && UNICODE_PUNCT.test(beforeClose)
          const afterClosePunct = !afterCloseWs && UNICODE_PUNCT.test(afterClose)
          const canClose = !beforeCloseWs && (afterCloseWs || afterClosePunct)
          if (canClose) {
            if (closeRun !== run || j === openEnd) return null
            const innerText = normalizeSoftBreaks(s.slice(openEnd, j))
            if (innerText === null) return null
            if (!flushText(i)) return null
            const inner: PhrasingContent[] = [{ type: "text", value: innerText }]
            out.push(run === 2 ? { type: "strong", children: inner } : { type: "emphasis", children: inner })
            i = closeEnd
            textStart = closeEnd
            if (closeEnd < n && !hasPendingTilde) {
              commitEnd = closeEnd
              commitCount = out.length
            }
            matched = true
            break
          }
          const innerCanOpen = (beforeCloseWs || beforeClosePunct) && !afterCloseWs
          if (innerCanOpen) return null
          j = closeEnd
          continue
        }
        if (c === 42 || c === 96 || c === 126 || c === 91) return null
        if ((c === 64 || c === 104 || c === 72 || c === 119 || c === 87) && startsBareAutolink(s, j)) return null
        j++
      }
      if (!matched) return null
      continue
    }

    if (code === 96 /* ` */) {
      if (i + 1 < n && s.charCodeAt(i + 1) === 96) return null
      const openEnd = i + 1
      const j = s.indexOf("`", openEnd)
      if (j <= openEnd) return null
      if (j + 1 < n && s.charCodeAt(j + 1) === 96) return null
      if (s.charCodeAt(openEnd) === 32 && s.charCodeAt(j - 1) === 32) return null
      const rawCode = s.slice(openEnd, j)
      if (rawCode.includes("\n")) return null
      if (!flushText(i)) return null
      out.push({ type: "inlineCode", value: rawCode })
      i = j + 1
      textStart = i
      if (i < n && !hasPendingTilde) {
        commitEnd = i
        commitCount = out.length
      }
      continue
    }

    if (code === 126 /* ~ */) {
      let run = 1
      while (i + run < n && s.charCodeAt(i + run) === 126) run++
      if (run === 1) {
        if (s.indexOf("~", i + 1) >= 0) return null
        hasPendingTilde = true
        i++
        continue
      }
      if (run !== 2) return null
      const openEnd = i + 2
      const afterOpen = nextCodePoint(s, openEnd)
      if (isWs(afterOpen)) return null
      let j = openEnd
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 126) break
        if (c === 42 || c === 96 || c === 95 || c === 91) return null
        if ((c === 64 || c === 104 || c === 72 || c === 119 || c === 87) && startsBareAutolink(s, j)) return null
        j++
      }
      if (j >= n || j === openEnd) return null
      let closeRun = 0
      while (j + closeRun < n && s.charCodeAt(j + closeRun) === 126) closeRun++
      if (closeRun !== 2) return null
      const beforeClose = prevCodePoint(s, j)
      if (isWs(beforeClose)) return null
      const innerText = normalizeSoftBreaks(s.slice(openEnd, j))
      if (innerText === null) return null
      if (!flushText(i)) return null
      out.push({ type: "delete", children: [{ type: "text", value: innerText }] })
      i = j + 2
      textStart = i
      if (i < n && !hasPendingTilde) {
        commitEnd = i
        commitCount = out.length
      }
      continue
    }

    if (code === 91 /* [ */) {
      let j = i + 1
      while (j < n) {
        const c = s.charCodeAt(j)
        if (c === 93 /* ] */) break
        if (c === 91 || c === 10 || c === 42 || c === 95 || c === 96 || c === 126) return null
        j++
      }
      if (j <= i + 1 || j + 1 >= n || s.charCodeAt(j + 1) !== 40 /* ( */) return null
      const urlStart = j + 2
      const closeParen = s.indexOf(")", urlStart)
      if (closeParen <= urlStart) return null
      const url = s.slice(urlStart, closeParen)
      if (!SIMPLE_LINK_URL.test(url)) return null
      const label = s.slice(i + 1, j)
      if (!flushText(i)) return null
      out.push({ type: "link", title: null, url, children: [{ type: "text", value: label }] })
      i = closeParen + 1
      textStart = i
      if (i < n && !hasPendingTilde) {
        commitEnd = i
        commitCount = out.length
      }
      continue
    }

    i++
  }

  if (!flushText(n)) return null
  return { nodes: out, commitEnd, commitCount }
}

interface InlineCacheEntry {
  key: string
  prefixRaw: string
  prefixNodes: PhrasingContent[]
}

const INLINE_CACHE_MAX = 8
const inlineCache: InlineCacheEntry[] = []

let inlinePrefixHits = 0

/** Inline prefix cache reuse counter for regression testing. */
export const inlineCacheStats = () => ({ inlinePrefixHits })

const TAIL_UNSAFE_START = /^[*_~`[\]<\\&\r\n@]|^(?:https?:|www\.)/i

/** Parse an ambiguous/complex active tail via `fromMarkdown` while preserving the already-committed prefix nodes. */
export const parseFallbackTail = (tail: string, options: Options): PhrasingContent[] | null => {
  if (!tail) return []
  if (TAIL_UNSAFE_START.test(tail)) return null
  if (tail.includes("]:")) return null
  const ns = fromMarkdown("a" + tail, options).children
  if (ns.length !== 1 || ns[0].type !== "paragraph") return null
  const kids = ns[0].children
  if (kids.length === 0 || kids[0].type !== "text" || !kids[0].value.startsWith("a")) return null
  const firstVal = kids[0].value.slice(1)
  if (firstVal.length > 0) {
    kids[0] = { type: "text", value: firstVal }
    return kids
  }
  return kids.slice(1)
}

const lookupInlineCache = (key: string, s: string): { idx: number; entry?: InlineCacheEntry } => {
  let bestIdx = -1
  let bestLen = 0
  for (let i = 0; i < inlineCache.length; i++) {
    const e = inlineCache[i]
    if (e.key !== key) continue
    const plen = e.prefixRaw.length
    if (plen > bestLen && s.length >= plen && s.startsWith(e.prefixRaw)) {
      bestLen = plen
      bestIdx = i
    }
  }
  if (bestIdx >= 0) {
    inlinePrefixHits++
    return { idx: bestIdx, entry: inlineCache[bestIdx] }
  }
  return { idx: -1 }
}

const storeInlineCache = (
  idx: number,
  key: string,
  s: string,
  commitEnd: number,
  nodes: readonly PhrasingContent[],
  commitCount: number,
  prevCommitCount: number,
): void => {
  if (commitEnd <= 0 || commitCount <= 0) return
  const prefixNodes: PhrasingContent[] = idx >= 0 ? inlineCache[idx].prefixNodes.slice(0, prevCommitCount) : []
  for (let k = prevCommitCount; k < commitCount; k++) {
    const detached = detachPhrasing(nodes[k])
    ;(nodes as PhrasingContent[])[k] = detached
    prefixNodes.push(detached)
  }
  const prefixRaw = detachString(s.slice(0, commitEnd))
  if (idx >= 0) {
    const entry = inlineCache[idx]
    entry.prefixRaw = prefixRaw
    entry.prefixNodes = prefixNodes
    if (idx > 0) {
      inlineCache.splice(idx, 1)
      inlineCache.unshift(entry)
    }
  } else {
    inlineCache.unshift({ key, prefixRaw, prefixNodes })
    if (inlineCache.length > INLINE_CACHE_MAX) inlineCache.pop()
  }
}

const parseCachedInline = (key: string, trimmed: string, options: Options): PhrasingContent[] | null => {
  const { idx, entry } = lookupInlineCache(key, trimmed)
  const startIndex = entry ? entry.prefixRaw.length : 0
  const prefixNodes = entry ? entry.prefixNodes : []
  const res = scanInline(trimmed, startIndex, prefixNodes)
  if (!res) {
    if (startIndex > 0) {
      const fallbackTail = parseFallbackTail(trimmed.slice(startIndex), options)
      if (fallbackTail) return [...prefixNodes, ...fallbackTail]
    }
    return null
  }
  if (res.commitEnd > startIndex) {
    storeInlineCache(idx, key, trimmed, res.commitEnd, res.nodes, res.commitCount, prefixNodes.length)
  }
  return res.nodes
}

/** Fast-path a single inline line (used by tables, flat lists, and open table headers). */
export const parseInlineLine = (raw: string, options: Options): PhrasingContent[] => {
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/g, "")
  if (!trimmed) return []
  if (!INLINE_HARD_UNSAFE.test(trimmed)) {
    if (!INLINE_TRIGGER.test(trimmed)) return [{ type: "text", value: trimmed }]
    const fast = scanInline(trimmed, 0, [])
    if (fast) return fast.nodes
  }
  const ns = fromMarkdown(trimmed, options).children
  if (ns.length === 1 && ns[0].type === "paragraph") return ns[0].children
  return [{ type: "text", value: trimmed }]
}

const isSafeParagraphBlock = (block: string): boolean => {
  if (block.includes("\r")) return false
  let nl = block.indexOf("\n")
  const firstLine = nl < 0 ? block : block.slice(0, nl)
  if (MAY_BE_BLOCK.test(firstLine)) return false
  if (nl < 0) return !block.includes("|")
  if (block.includes("|")) return false
  while (nl >= 0) {
    const nextStart = nl + 1
    const nextNl = block.indexOf("\n", nextStart)
    const line = nextNl < 0 ? block.slice(nextStart) : block.slice(nextStart, nextNl)
    if (PARA_INTERRUPT.test(line)) return false
    nl = nextNl
  }
  return true
}

const parseFastHeading = (block: string, options: Options): RootContent[] | null => {
  if (block.includes("\n") || block.includes("\r")) return null
  const m = HEADING_LINE.exec(block)
  if (!m) return null
  const depth = m[1].length as Heading["depth"]
  const body = (m[2] ?? "").replace(/^[ \t]+|[ \t]+$/g, "")
  if (!body) return [{ type: "heading", depth, children: [] }]
  if (body.endsWith("#")) return null
  const children = parseCachedInline(`h${depth}`, body, options)
  if (!children) return null
  return [{ type: "heading", depth, children }]
}

/** Try incremental fast-path parsing for paragraphs and ATX headings. */
export const parseFastInlineBlock = (block: string, options: Options): RootContent[] | null => {
  const c0 = block.charCodeAt(0)
  if (c0 === 35 /* # */ || c0 === 32) {
    const heading = parseFastHeading(block, options)
    if (heading) return heading
  }
  if (!isSafeParagraphBlock(block)) return null
  const trimmed = block.replace(/^[ \t]+|[ \t]+$/g, "")
  if (!trimmed) return []
  const children = parseCachedInline("p", trimmed, options)
  if (!children) return null
  return [{ type: "paragraph", children }]
}
