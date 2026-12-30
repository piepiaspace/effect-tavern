// A turn's text as the blocks a reader is shown, one implementation for whoever counts them: the page draws block n and
// puts a picture after it (client prose.tsx), and a media companion is told which paragraph is the nth
// (capabilities/media.ts). No Markdown parser: whether a cut is paragraphs alone is a question about how its lines begin.

// a fence opens on a run of three or more backticks (then no backtick on the line: ```a``` is inline code) or tildes
export const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/
export const FENCE_CLOSE = /^ {0,3}[`~]+\s*$/

// Any line that could start a non-paragraph CommonMark/GFM block (heading, blockquote, list, thematic break,
// setext underline, HTML block, link/footnote definition, or fence).
export const MAY_BE_BLOCK =
  /^[ \t]*(?:[#>~`<]|\[[^\n\]]+\]:|[-*+](?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|\d+[.)](?:[ \t]|$)|[=-]+[ \t]*$)/

/** A tag that opens an HTML block wherever it stands (CommonMark's kinds 1 to 6). */
const HTML =
  /^[ \t]*<(?:!--|\?|![A-Za-z]|!\[CDATA\[|(?:script|pre|style|textarea)(?:[\s>]|$)|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$))/i
/** What ends a paragraph and starts another block: a heading, a quote, a scene cut, a fence, a footnote's text. */
const BREAKS =
  /^[ \t]*(?:#{1,6}(?:[ \t]|$)|>|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|`{3,}[^`]*$|~{3,}|\[\^[^\]\s]+\]:)/
/** A list item under a paragraph needs its text and, numbered, starts at 1; at the head of a cut any marker opens one. */
const ITEM = /^[ \t]*(?:[-*+]|1[.)])[ \t]+\S/
const FIRST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
/** A line under a paragraph that makes it a heading. */
const UNDERLINE = /^[ \t]*(?:=+|-+)[ \t]*$/
/** At the head of a cut only, since neither interrupts a paragraph: a tag alone on its line, and a link's definition. */
const FIRST_TAG =
  /^[ \t]*<(?:\/[A-Za-z][A-Za-z0-9-]*\s*|[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?)>[ \t]*$/
const DEFINITION =
  /^[ \t]*\[(?!\s*\])[^[\]]+\]:[ \t]*(?:<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/
/** A table's second row, whose cells must match the row above. */
const DELIMITERS = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
const cells = (row: string): number =>
  row
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/).length

/** Whether a cut (lines with no blank one between them) is Markdown paragraphs and nothing else. */
const isParagraph = (cut: string): boolean => {
  const ls = cut.split("\n")
  const table = cut.includes("|")
  return ls.every((line, i) => {
    if (BREAKS.test(line) || HTML.test(line)) return false
    if (!i) return !FIRST_ITEM.test(line) && !FIRST_TAG.test(line) && !DEFINITION.test(line)
    if (ITEM.test(line) || UNDERLINE.test(line)) return false
    return !(table && DELIMITERS.test(line) && cells(line) === cells(ls[i - 1]))
  })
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
  const result = isParagraph(cut) ? cut.split(/(?<! {2}|\\)\n/) : [cut]
  if (linesCache.size >= LINES_CACHE_MAX) linesCache.clear()
  linesCache.set(cut, result)
  return result
}

interface BlocksCacheEntry {
  text: string
  prefixLen: number
  prefix: string[]
  result: string[]
}

/** Detach a substring from a larger parent string so V8 sliced strings do not pin old streaming buffers. */
export const detachString = (s: string): string => (s.length ? ` ${s}`.slice(1) : "")

/** Small bounded LRU cache for incremental `blocks()` splitting so concurrent callers never evict an active stream. */
const createBlocksCache = (max = 8) => {
  const entries: BlocksCacheEntry[] = []
  let prefixHits = 0
  let exactHits = 0
  const promote = (i: number): BlocksCacheEntry => {
    const entry = entries[i]
    if (i > 0) {
      entries.splice(i, 1)
      entries.unshift(entry)
    }
    return entry
  }
  return {
    stats: () => ({ prefixHits, exactHits }),
    lookup: (text: string): { exact?: string[]; prefixIndex: number; prefix?: BlocksCacheEntry } => {
      let prefixIndex = -1
      let bestLen = -1
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (entry.text === text) {
          exactHits++
          return { exact: promote(i).result.slice(), prefixIndex: -1 }
        }
        if (
          entry.prefixLen > 0 &&
          text.length > entry.text.length &&
          entry.text.length > bestLen &&
          text.startsWith(entry.text)
        ) {
          prefixIndex = i
          bestLen = entry.text.length
        }
      }
      if (prefixIndex >= 0) {
        prefixHits++
        return { prefixIndex, prefix: entries[prefixIndex] }
      }
      return { prefixIndex: -1 }
    },
    store: (prefixIndex: number, text: string, prefixLen: number, prefix: string[], result: string[]) => {
      if (prefixIndex >= 0) {
        const entry = entries[prefixIndex]
        entry.text = text
        entry.prefixLen = prefixLen
        entry.prefix = prefix
        entry.result = result
        promote(prefixIndex)
      } else {
        entries.unshift({ text, prefixLen, prefix, result })
        if (entries.length > max) entries.pop()
      }
    },
  }
}

const blocksCache = createBlocksCache(8)

/** Cache reuse counters for regression testing. */
export const blocksCacheStats = blocksCache.stats

/** A turn's text as blocks: cut at blank lines, and a cut of plain prose at each newline (`lines`), except inside a
 *  fence, which keeps its blank lines and closes at a run of its own character at least as long. */
export const blocks = (text: string): string[] => {
  const { exact, prefixIndex, prefix } = blocksCache.lookup(text)
  if (exact) return exact
  const out = prefix ? prefix.prefix.slice() : []
  let prefixLen = prefix ? prefix.prefixLen : 0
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
        for (const b of lines(cur.join("\n"))) out.push(detachString(b))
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
  blocksCache.store(prefixIndex, text, prefixLen, prefixLen > 0 ? out.slice(0, prefixCount) : [], out)
  return out.slice()
}
