// Incremental blockquote parser with bounded prefix cache. Reuses committed earlier `Paragraph` nodes and committed
// inline `PhrasingContent` prefixes inside the active trailing paragraph across streaming frames.
import type { Blockquote, Paragraph, PhrasingContent, RootContent } from "mdast"
import type { Options } from "mdast-util-from-markdown"
import { detachString, MAY_BE_BLOCK } from "@effect-tavern/runtime/src/blocks.ts"
import { detachPhrasing, parseFallbackTail, scanInline } from "./markdown-inline.ts"

const QUOTE_LINE = /^ {0,3}>( ?)(.*)$/

interface QuoteCacheEntry {
  rawPrefix: string
  committedParagraphs: Paragraph[]
  activeStrippedPrefix: string
  activePrefixNodes: PhrasingContent[]
}

const QUOTE_CACHE_MAX = 4
const quoteCache: QuoteCacheEntry[] = []
let quotePrefixHits = 0

/** Blockquote prefix cache reuse counter for regression testing. */
export const quoteCacheStats = () => ({ quotePrefixHits })

interface TailChunk {
  strippedStart: number
  rawStart: number
  len: number
}

const mapStrippedToRaw = (chunks: readonly TailChunk[], strippedOffset: number): number => {
  for (let k = chunks.length - 1; k >= 0; k--) {
    const c = chunks[k]
    if (strippedOffset >= c.strippedStart && strippedOffset <= c.strippedStart + c.len) {
      return c.rawStart + (strippedOffset - c.strippedStart)
    }
  }
  return -1
}

/** Incrementally parse a blockquote block (`>` prefixed lines), reusing committed paragraphs and inline prefixes. */
export const parseFastBlockquote = (block: string, options: Options): RootContent[] | null => {
  if (block.includes("\r")) return null
  let bestIdx = -1
  let bestLen = 0
  for (let i = 0; i < quoteCache.length; i++) {
    const e = quoteCache[i]
    const plen = e.rawPrefix.length
    if (plen > bestLen && block.length >= plen && block.startsWith(e.rawPrefix)) {
      bestLen = plen
      bestIdx = i
    }
  }

  const entry = bestIdx >= 0 ? quoteCache[bestIdx] : undefined
  if (entry) quotePrefixHits++

  const committedParagraphs: Paragraph[] = entry ? entry.committedParagraphs.slice() : []
  let activePrefixNodes: PhrasingContent[] = entry ? entry.activePrefixNodes : []
  let activeStrippedPrefix = entry ? entry.activeStrippedPrefix : ""
  let pos = entry ? entry.rawPrefix.length : 0
  let inContinuationLine = pos > 0 && activeStrippedPrefix.length > 0

  let tailStripped = ""
  let tailChunks: TailChunk[] = []
  let lastCommittedRawPos = pos
  const n = block.length

  const flushCompletedParagraph = (): boolean => {
    const combined = activeStrippedPrefix + tailStripped
    const trimmed = combined.replace(/[ \t]+$/g, "")
    if (!trimmed) {
      activePrefixNodes = []
      activeStrippedPrefix = ""
      tailStripped = ""
      tailChunks = []
      return true
    }
    const res = scanInline(trimmed, activeStrippedPrefix.length, activePrefixNodes)
    let paraChildren: PhrasingContent[]
    if (res) {
      paraChildren = res.nodes.map((node, idx) => (idx < activePrefixNodes.length ? node : detachPhrasing(node)))
    } else if (activeStrippedPrefix.length > 0) {
      const fallbackTail = parseFallbackTail(trimmed.slice(activeStrippedPrefix.length), options)
      if (!fallbackTail) return false
      paraChildren = [...activePrefixNodes, ...fallbackTail.map(detachPhrasing)]
    } else {
      return false
    }
    committedParagraphs.push({ type: "paragraph", children: paraChildren })
    activePrefixNodes = []
    activeStrippedPrefix = ""
    tailStripped = ""
    tailChunks = []
    return true
  }

  while (pos <= n) {
    const nl = block.indexOf("\n", pos)
    const lineEnd = nl < 0 ? n : nl
    if (inContinuationLine) {
      inContinuationLine = false
      const seg = block.slice(pos, lineEnd)
      if (seg.length > 0) {
        tailChunks.push({ strippedStart: tailStripped.length, rawStart: pos, len: seg.length })
        tailStripped += seg
      }
      if (nl < 0) break
      pos = nl + 1
      continue
    }

    const line = block.slice(pos, lineEnd)
    const qm = QUOTE_LINE.exec(line)
    if (!qm) return null
    const body = qm[2]
    if (qm[1] === "" && body.startsWith("\t")) return null
    const bodyRawStart = pos + (line.length - body.length)

    if (!body.trim()) {
      if (activeStrippedPrefix.length > 0 || tailStripped.length > 0) {
        if (!flushCompletedParagraph()) return null
      }
      if (nl >= 0) lastCommittedRawPos = nl + 1
    } else {
      if (MAY_BE_BLOCK.test(body) || body.includes("|")) return null
      if (activeStrippedPrefix.length > 0 || tailStripped.length > 0) {
        tailChunks.push({ strippedStart: tailStripped.length, rawStart: pos - 1, len: 1 })
        tailStripped += "\n"
        tailChunks.push({ strippedStart: tailStripped.length, rawStart: bodyRawStart, len: body.length })
        tailStripped += body
      } else {
        let lead = 0
        while (lead < body.length && (body.charCodeAt(lead) === 32 || body.charCodeAt(lead) === 9)) lead++
        const content = lead > 0 ? body.slice(lead) : body
        tailChunks.push({ strippedStart: 0, rawStart: bodyRawStart + lead, len: content.length })
        tailStripped = content
      }
    }

    if (nl < 0) break
    pos = nl + 1
  }

  const children: Paragraph[] = committedParagraphs.slice()
  let nextRawPrefixLen = lastCommittedRawPos
  let nextActiveStripped = ""
  let nextActiveNodes: PhrasingContent[] = []

  if (activeStrippedPrefix.length > 0 || tailStripped.length > 0) {
    const combined = activeStrippedPrefix + tailStripped
    const trimmed = combined.replace(/[ \t]+$/g, "")
    if (trimmed.length > 0) {
      const res = scanInline(trimmed, activeStrippedPrefix.length, activePrefixNodes)
      if (res) {
        if (res.commitEnd > activeStrippedPrefix.length) {
          const mappedRaw = mapStrippedToRaw(tailChunks, res.commitEnd - activeStrippedPrefix.length)
          if (mappedRaw > nextRawPrefixLen) {
            nextRawPrefixLen = mappedRaw
            nextActiveStripped = detachString(trimmed.slice(0, res.commitEnd))
            nextActiveNodes = activePrefixNodes.slice()
            for (let k = activePrefixNodes.length; k < res.commitCount; k++) {
              const detached = detachPhrasing(res.nodes[k])
              res.nodes[k] = detached
              nextActiveNodes.push(detached)
            }
          }
        } else if (entry && activeStrippedPrefix.length > 0) {
          nextRawPrefixLen = entry.rawPrefix.length
          nextActiveStripped = entry.activeStrippedPrefix
          nextActiveNodes = entry.activePrefixNodes
        }
        children.push({ type: "paragraph", children: res.nodes })
      } else if (activeStrippedPrefix.length > 0) {
        const fallbackTail = parseFallbackTail(trimmed.slice(activeStrippedPrefix.length), options)
        if (!fallbackTail) return null
        if (entry) {
          nextRawPrefixLen = entry.rawPrefix.length
          nextActiveStripped = entry.activeStrippedPrefix
          nextActiveNodes = entry.activePrefixNodes
        }
        children.push({ type: "paragraph", children: [...activePrefixNodes, ...fallbackTail] })
      } else {
        return null
      }
    }
  }

  if (nextRawPrefixLen > 0) {
    const nextEntry: QuoteCacheEntry = {
      rawPrefix: detachString(block.slice(0, nextRawPrefixLen)),
      committedParagraphs,
      activeStrippedPrefix: nextActiveStripped,
      activePrefixNodes: nextActiveNodes,
    }
    if (bestIdx >= 0) {
      quoteCache[bestIdx] = nextEntry
      if (bestIdx > 0) {
        quoteCache.splice(bestIdx, 1)
        quoteCache.unshift(nextEntry)
      }
    } else {
      quoteCache.unshift(nextEntry)
      if (quoteCache.length > QUOTE_CACHE_MAX) quoteCache.pop()
    }
  }

  const quote: Blockquote = { type: "blockquote", children }
  return [quote]
}
