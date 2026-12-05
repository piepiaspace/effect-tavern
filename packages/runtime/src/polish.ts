// The polish engine (issues #3, #267, #320): code finds sentences/spans of a turn's prose that hit the lexicon or
// repeat across recent turns, so one targeted call can rewrite those and nothing else. Pure: no model, no session.
// A lexicon entry is a literal, a short wildcard (`*` = up to 18 non-newline, non-masked chars), or a simple literal
// alternation (`嘴角*(勾起|挂着)`). Dialogue (inside 「」, 『』, “” or ‘’, nested by depth) is never scanned, while short
// mid-sentence scare-quotes (“异常”) remain visible. A hit marks its whole sentence with exact coordinates into the
// prose, and adjacent hit sentences in the same paragraph can be merged into one `<target>` sentence group.
import { Schema } from "effect"

export const Entry = Schema.Struct({
  id: Schema.String,
  pattern: Schema.String,
  hint: Schema.optionalKey(Schema.String),
  max: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  enabled: Schema.optionalKey(Schema.Boolean),
})
export type Entry = typeof Entry.Type
export type Rule = Omit<Entry, "id">

export const PolishScope = Schema.Literals(["tail", "paragraph"])
export type PolishScope = typeof PolishScope.Type

/** Optional semantic check run via BoundDecision (#314 / #267) when a decision model is configured. */
export const PolishJudge = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  judge: Schema.String,
  scope: Schema.optionalKey(PolishScope),
  enabled: Schema.optionalKey(Schema.Boolean),
})
export type PolishJudge = typeof PolishJudge.Type

/** Pack-level polish configuration beyond the lexicon table. */
export const PolishConfig = Schema.Struct({
  echo: Schema.optionalKey(Schema.Boolean),
  judges: Schema.optionalKey(Schema.Array(PolishJudge)),
})
export type PolishConfig = typeof PolishConfig.Type

/** A span to polish: `text.slice(start, end)` is the sentence/group/paragraph, `hits` the matched runs, `hints` their hints. */
export interface Target {
  id: string
  start: number
  end: number
  hits: string[]
  hints: string[]
}

export const FLOOR = 200 // prose shorter than this is not worth a call (Story Oracle's cost gate)
const RUN = 18 // `*` spans at most this many characters (within one line, never crossing dialogue mask)
const HIDDEN = "\u0000" // a masked dialogue character: no pattern matches it, `*` does not cross it
const CACHE_LIMIT = 512

const isStop = (code: number) =>
  code === 0x3002 || // 。
  code === 0xff01 || // ！
  code === 0xff1f || // ？
  code === 0x21 || // !
  code === 0x3f || // ?
  code === 0x2026 // …

const isOpen = (code: number) =>
  code === 0x300c || // 「
  code === 0x300e || // 『
  code === 0x201c || // “
  code === 0x2018 // ‘

const isCloseCode = (code: number) =>
  code === 0x300d || // 」
  code === 0x300f || // 』
  code === 0x201d || // ”
  code === 0x2019 // ’

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a || code === 0x3000

const LETTER = /\p{L}/u

/** Whether `cs[i]` closes a quote: any closer except ’ before a letter, which is an apostrophe (don’t, rock ’n’ roll)
 *  and would otherwise end a “…” early and lay the rest of the speech open to the scan. */
const closing = (text: string, i: number) => {
  if (i >= text.length) return false
  const code = text.charCodeAt(i)
  if (!isCloseCode(code)) return false
  if (code === 0x2019 && i + 1 < text.length && LETTER.test(text[i + 1])) return false
  return true
}

const isScareBreak = (code: number) =>
  isStop(code) ||
  isOpen(code) ||
  code === 0x0a ||
  code === 0xff0c || // ，
  code === 0x2c || // ,
  code === 0x2e || // .
  code === 0xff1a || // ：
  code === 0x3a || // :
  code === 0xff1b || // ；
  code === 0x3b // ;

const SPEECH_CUE = new Set("说道问喊叫句回念写吐答唱笑叹骂呼称")

/** Detect short mid-sentence inline scare/label quotes (`“异常”`, `“被包裹”`) that are emphasis rather than speech:
 *  not at paragraph start, not after a speech colon or speech cue char, 1..4 chars before closing `”`, no internal punctuation. */
const inlineScareEnd = (text: string, i: number, lineStart: number): number => {
  if (text.charCodeAt(i) !== 0x201c) return -1
  let prev = i - 1
  while (prev >= lineStart && isSpace(text.charCodeAt(prev))) prev--
  if (prev < lineStart) return -1 // starts the paragraph -> treat as dialogue
  const prevCode = text.charCodeAt(prev)
  if (prevCode === 0xff1a || prevCode === 0x3a || SPEECH_CUE.has(text[prev])) return -1 // preceded by ： / : / speech cue -> speech
  const limit = Math.min(text.length, i + 6) // opening + up to 4 chars + closing
  for (let j = i + 1; j < limit; j++) {
    const code = text.charCodeAt(j)
    if (code === 0x201d) return j > i + 1 ? j : -1
    if (isScareBreak(code)) return -1
  }
  return -1
}

export interface ParsedProse {
  readonly spans: [number, number][]
  readonly masked: string
}

/** Single-pass quote-depth state machine: computes both sentence spans [start, end) and the dialogue-masked string
 *  (same length in UTF-16 code units so offsets align). Replaces the separate `sentences()` + `mask()` loops (#320). */
export const parseProse = (text: string): ParsedProse => {
  const spans: [number, number][] = []
  const maskParts: string[] = []
  const len = text.length
  let start = 0
  let lineStart = 0
  let depth = 0
  let copyFrom = 0
  let hiddenFrom = -1
  let scareEnd = -1

  const flushMask = (end: number) => {
    if (hiddenFrom >= 0) {
      maskParts.push(HIDDEN.repeat(end - hiddenFrom))
      hiddenFrom = -1
      copyFrom = end
    } else if (end > copyFrom) {
      maskParts.push(text.slice(copyFrom, end))
      copyFrom = end
    }
  }

  const pushSpan = (end: number) => {
    while (start < end && isSpace(text.charCodeAt(start))) start++
    if (start < end) spans.push([start, end])
    start = end
  }

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x0a) {
      flushMask(i + 1)
      pushSpan(i)
      depth = 0
      scareEnd = -1
      lineStart = i + 1
      continue
    }

    // Inline scare-quote (`“异常”`): unmasked and does not alter dialogue depth
    if (depth === 0 && i === scareEnd) {
      scareEnd = -1
      continue
    }
    if (depth === 0 && scareEnd < 0 && code === 0x201c) {
      const end = inlineScareEnd(text, i, lineStart)
      if (end > 0) {
        scareEnd = end
        continue
      }
    }

    let isMasked: boolean
    if (isOpen(code)) {
      depth++
      isMasked = true
    } else if (closing(text, i)) {
      const wasIn = depth > 0
      if (wasIn) depth--
      isMasked = wasIn
      if (isMasked && hiddenFrom < 0) {
        if (i > copyFrom) maskParts.push(text.slice(copyFrom, i))
        hiddenFrom = i
      } else if (!isMasked && hiddenFrom >= 0) {
        maskParts.push(HIDDEN.repeat(i - hiddenFrom))
        hiddenFrom = -1
        copyFrom = i
      }
      if (wasIn && depth === 0) {
        let prev = i - 1
        while (prev >= lineStart && isCloseCode(text.charCodeAt(prev))) prev--
        if (prev >= lineStart && isStop(text.charCodeAt(prev))) {
          while (closing(text, i + 1)) {
            i++
            // any consecutive closing quotes outside depth stay unmasked or masked as appropriate
          }
          pushSpan(i + 1)
        }
      }
      continue
    } else {
      isMasked = depth > 0
    }

    if (isMasked && hiddenFrom < 0) {
      if (i > copyFrom) maskParts.push(text.slice(copyFrom, i))
      hiddenFrom = i
    } else if (!isMasked && hiddenFrom >= 0) {
      maskParts.push(HIDDEN.repeat(i - hiddenFrom))
      hiddenFrom = -1
      copyFrom = i
    }

    if (depth === 0 && (isStop(code) || (code === 0x2e && (i + 1 >= len || isSpace(text.charCodeAt(i + 1)))))) {
      while (i + 1 < len && isStop(text.charCodeAt(i + 1))) i++
      while (closing(text, i + 1)) i++
      pushSpan(i + 1)
    }
  }

  flushMask(len)
  pushSpan(len)
  return { spans, masked: maskParts.length === 1 ? maskParts[0] : maskParts.join("") }
}

/** Sentence spans [start, end) of `text`. */
export const sentences = (text: string): [number, number][] => parseProse(text).spans

const escapeLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Compile a wildcard + simple literal alternation pattern (`*`, `(a|b|c)`, `(a*b|c*d)`) to a global RegExp, with bounded cache (#320). */
const compileCache = new Map<string, RegExp>()
const WILDCARD = `[^${HIDDEN}\\n。！？!?…]{0,${RUN}}?`
const ALT_GROUP = /\(([^()|]+(?:\|[^()|]+)+)\)/g

const compileLiteralWithWildcard = (segment: string): string => segment.split("*").map(escapeLiteral).join(WILDCARD)

const compile = (pattern: string): RegExp => {
  const cached = compileCache.get(pattern)
  if (cached) return cached
  // `*` never crosses dialogue mask, newlines, or sentence terminators so every hit stays within a single sentence
  let source = ""
  let last = 0
  ALT_GROUP.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ALT_GROUP.exec(pattern)) !== null) {
    if (m.index > last) source += compileLiteralWithWildcard(pattern.slice(last, m.index))
    const branches = m[1].split("|").map(compileLiteralWithWildcard)
    source += `(?:${branches.join("|")})`
    last = m.index + m[0].length
  }
  if (last < pattern.length) source += compileLiteralWithWildcard(pattern.slice(last))
  const re = new RegExp(source, "g")
  if (compileCache.size >= CACHE_LIMIT) {
    const oldest = compileCache.keys().next().value
    if (oldest !== undefined) compileCache.delete(oldest)
  }
  compileCache.set(pattern, re)
  return re
}

/** The sentences of `text` that hit `lexicon` outside dialogue, as targets `hit-1`, `hit-2`, … in document order.
 *  Single-pass per active rule over the masked prose, linearly merged into sentence spans (#320).
 *  When a rule has a density ceiling `max` (hits per 1000 chars) and exceeds it, the first `floor(max * len / 1000)`
 *  natural occurrences are kept untouched and only the excess occurrences are marked. */
export const scan = (text: string, lexicon: readonly Rule[], floor = FLOOR): Target[] => {
  if (text.length < floor) return []
  const rules = lexicon.filter((e) => e.enabled !== false && e.pattern.replace(/\*/g, "").trim())
  if (!rules.length) return []

  const { spans, masked } = parseProse(text)
  if (!spans.length) return []

  const bySpan = new Map<number, { hits: string[]; hints: string[] }>()

  for (const rule of rules) {
    const re = compile(rule.pattern)
    re.lastIndex = 0
    // Single-pass scan into sorted sentence spans, rewinding across cross-sentence boundaries so later sentences still match
    const valid: { sIdx: number; text: string }[] = []
    let sIdx = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(masked)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++
        continue
      }
      while (sIdx < spans.length && spans[sIdx][1] <= m.index) sIdx++
      if (sIdx >= spans.length) break
      if (m.index < spans[sIdx][0]) {
        re.lastIndex = spans[sIdx][0]
        continue
      }
      if (m.index + m[0].length > spans[sIdx][1]) {
        re.lastIndex = m.index + 1
        continue
      }
      valid.push({ sIdx, text: m[0] })
    }
    if (!valid.length) continue

    let startAt = 0
    if (rule.max !== undefined) {
      if (valid.length * 1000 <= rule.max * text.length) continue
      startAt = Math.floor((rule.max * text.length) / 1000)
    }

    for (let k = startAt; k < valid.length; k++) {
      const { sIdx: idx, text: hitText } = valid[k]
      let bucket = bySpan.get(idx)
      if (!bucket) {
        bucket = { hits: [], hints: [] }
        bySpan.set(idx, bucket)
      }
      bucket.hits.push(hitText)
      if (rule.hint && !bucket.hints.includes(rule.hint)) bucket.hints.push(rule.hint)
    }
  }

  if (!bySpan.size) return []
  const out: Target[] = []
  for (let i = 0; i < spans.length; i++) {
    const bucket = bySpan.get(i)
    if (!bucket) continue
    const [start, end] = spans[i]
    out.push({ id: `hit-${out.length + 1}`, start, end, hits: bucket.hits, hints: bucket.hints })
  }
  return out
}

/** Merge adjacent or overlapping targets within the same paragraph (no newline between them, only whitespace or overlap)
 *  into sentence-group targets so the polish model can restructure rhythm cleanly without splitting related slop (#267). */
export const mergeTargets = (text: string, targets: readonly Target[]): Target[] => {
  if (targets.length <= 1)
    return targets.map((t, i) => ({ ...t, id: `hit-${i + 1}`, hits: [...t.hits], hints: [...t.hints] }))
  const sorted = [...targets].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Target[] = [
    { id: "hit-1", start: sorted[0].start, end: sorted[0].end, hits: [...sorted[0].hits], hints: [...sorted[0].hints] },
  ]
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]
    const cur = sorted[i]
    const overlap = cur.start <= prev.end
    const gap = overlap ? "" : text.slice(prev.end, cur.start)
    if (overlap || (!gap.includes("\n") && gap.trim() === "")) {
      if (cur.end > prev.end) prev.end = cur.end
      for (const h of cur.hits) if (!prev.hits.includes(h)) prev.hits.push(h)
      for (const h of cur.hints) if (!prev.hints.includes(h)) prev.hints.push(h)
    } else {
      merged.push({
        id: `hit-${merged.length + 1}`,
        start: cur.start,
        end: cur.end,
        hits: [...cur.hits],
        hints: [...cur.hints],
      })
    }
  }
  return merged
}

// High-frequency Chinese functional particles: a repeated phrase must contain at least 2 content chars outside this set
// so grammar skeletons (`的时候`, `了一下`, `了过来`) are never flagged as imagery/epithet echo.
const PARTICLES = new Set(
  "的了着过在是不有这那他她它我你一上下里来去到把被让给对和与就也都很太又还而但可会能要已自无只才却将仍正最更从向往为因以之于其所并或且若如",
)
const contentChars = (s: string): number => {
  let n = 0
  for (const ch of s) if (!PARTICLES.has(ch)) n++
  return n
}

const ECHO_HINT = "近几轮反复出现过的描写词块，请换一种贴合当下动作的表达或直接略去"
const CJK_RUN = /[\u4e00-\u9fff]{4,}/g

export interface EchoOptions {
  /** Number of recent ancestor turns to compare against (default 5). */
  window?: number
  /** Minimum distinct history turns a phrase must have appeared in before flagging (default 3). */
  minTurns?: number
  /** Minimum CJK phrase length in characters (default 4). */
  minLen?: number
  /** Minimum prose length floor (default FLOOR). */
  floor?: number
  /** Entity names (card names, persona name, lore titles) excluded from echo detection. */
  whitelist?: readonly string[]
}

/** Cross-turn repetition (Echo) detector: finds CJK descriptive phrases (>= 4 chars) in `text` outside dialogue that
 *  already appeared in at least `minTurns` of the last `window` turns, excluding known entity names. Pure & ~1ms. */
export const scanEcho = (text: string, history: readonly string[], options: EchoOptions = {}): Target[] => {
  const { window = 5, minTurns = 3, minLen = 4, floor = FLOOR, whitelist = [] } = options
  if (text.length < floor || history.length < minTurns) return []
  const recent = history.slice(-window)
  if (recent.length < minTurns) return []

  const { spans, masked: rawMasked } = parseProse(text)
  if (!spans.length) return []

  // Mask whitelisted entity names into HIDDEN directly (longest-first, preserving UTF-16 offsets) so names are never
  // flagged and never swallow adjacent repeated descriptive phrases.
  const safeTerms = [...new Set(whitelist.map((s) => s.trim()).filter((s) => s.length >= 2))].sort(
    (a, b) => b.length - a.length,
  )
  const maskTerms = (s: string): string => {
    if (!safeTerms.length) return s
    let out = s
    for (const term of safeTerms) {
      if (!out.includes(term)) continue
      out = out.split(term).join(HIDDEN.repeat(term.length))
    }
    return out
  }
  const masked = maskTerms(rawMasked)

  // Build 4-gram -> bitmask of recent turns (max 30 turns fits in a 32-bit int)
  const gramMask = new Map<string, number>()
  const maskedHist = recent.map((h) => maskTerms(parseProse(h).masked))
  for (let t = 0; t < maskedHist.length; t++) {
    const bit = 1 << t
    const h = maskedHist[t]
    CJK_RUN.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = CJK_RUN.exec(h)) !== null) {
      const run = m[0]
      for (let i = 0; i <= run.length - minLen; i++) {
        const g = run.slice(i, i + minLen)
        gramMask.set(g, (gramMask.get(g) ?? 0) | bit)
      }
    }
  }

  const popcount = (n: number) => {
    let c = 0
    while (n) {
      n &= n - 1
      c++
    }
    return c
  }

  // Scan masked current text for maximal repeated substrings appearing in >= minTurns history turns
  const bySpan = new Map<number, string[]>()
  let sIdx = 0
  CJK_RUN.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CJK_RUN.exec(masked)) !== null) {
    const run = m[0]
    const runStart = m.index
    let i = 0
    while (i <= run.length - minLen) {
      const g = run.slice(i, i + minLen)
      const mask = gramMask.get(g) ?? 0
      if (popcount(mask) < minTurns) {
        i++
        continue
      }
      // Extend while the full contiguous candidate actually appears in >= minTurns distinct history turns
      let end = i + minLen
      while (end < run.length) {
        const nextG = run.slice(end - minLen + 1, end + 1)
        if (popcount(gramMask.get(nextG) ?? 0) < minTurns) break
        const cand = run.slice(i, end + 1)
        let seen = 0
        for (const h of maskedHist) if (h.includes(cand)) seen++
        if (seen >= minTurns) end++
        else break
      }
      const phrase = run.slice(i, end)
      if (contentChars(phrase) >= 2) {
        const absStart = runStart + i
        while (sIdx < spans.length && spans[sIdx][1] <= absStart) sIdx++
        if (sIdx < spans.length && absStart >= spans[sIdx][0]) {
          let list = bySpan.get(sIdx)
          if (!list) {
            list = []
            bySpan.set(sIdx, list)
          }
          if (!list.includes(phrase)) list.push(phrase)
        }
        i = end
      } else {
        i++
      }
    }
  }

  if (!bySpan.size) return []
  const out: Target[] = []
  for (let i = 0; i < spans.length; i++) {
    const hits = bySpan.get(i)
    if (!hits) continue
    const [start, end] = spans[i]
    out.push({ id: `hit-${out.length + 1}`, start, end, hits, hints: [ECHO_HINT] })
  }
  return out
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/** The prose as polish reads it: every target span wrapped in `<target id hits>`. */
export const marked = (text: string, targets: readonly Target[]) => {
  const parts: string[] = []
  let at = 0
  for (const t of targets) {
    parts.push(
      text.slice(at, t.start),
      `<target id="${t.id}" hits="${escapeAttr(t.hits.join("、"))}">`,
      text.slice(t.start, t.end),
      "</target>",
    )
    at = t.end
  }
  parts.push(text.slice(at))
  return parts.join("")
}

/** The prose with each answered target replaced by its answer, in a single forward O(N) pass (#320).
 *  An echo is a pass-through. When `allowDelete` is true (default, #267), an explicit blank answer `""` deletes the
 *  target (including whole-paragraph targets) as long as the turn retains other non-whitespace prose, collapsing any
 *  orphaned blank line left behind; deleting the entire turn safely falls back to keeping the original text. */
export const splice = (
  text: string,
  targets: readonly Target[],
  out: Readonly<Record<string, string>>,
  { allowDelete = true }: { allowDelete?: boolean } = {},
) => {
  if (!targets.length) return text
  const hasBlank = allowDelete && targets.some((t) => out[t.id] !== undefined && !out[t.id].trim())
  let allowAllBlanks = false
  if (hasBlank) {
    let at = 0
    for (const t of targets) {
      if (text.slice(at, t.start).trim()) {
        allowAllBlanks = true
        break
      }
      const v = out[t.id]
      if (v === undefined ? text.slice(t.start, t.end).trim() : v.trim()) {
        allowAllBlanks = true
        break
      }
      at = t.end
    }
    if (!allowAllBlanks && text.slice(at).trim()) allowAllBlanks = true
  }

  const parts: string[] = []
  const deletedAt: number[] = []
  let at = 0
  let outLen = 0
  for (const t of targets) {
    const before = text.slice(at, t.start)
    parts.push(before)
    outLen += before.length
    const v = out[t.id]
    if (v === undefined) {
      const orig = text.slice(t.start, t.end)
      parts.push(orig)
      outLen += orig.length
    } else if (!v.trim()) {
      if (allowAllBlanks) {
        deletedAt.push(outLen)
      } else {
        const orig = text.slice(t.start, t.end)
        parts.push(orig)
        outLen += orig.length
      }
    } else {
      parts.push(v)
      outLen += v.length
    }
    at = t.end
  }
  parts.push(text.slice(at))
  let result = parts.join("")

  // Collapse orphaned blank lines where whole-paragraph targets were deleted, without touching unrelated whitespace.
  const isBreak = (code: number) => code === 0x0a || code === 0x0d
  for (let i = deletedAt.length - 1; i >= 0; i--) {
    const pos = Math.min(deletedAt[i], result.length)
    const prevNl = pos > 0 ? result.lastIndexOf("\n", pos - 1) : -1
    const ls = prevNl < 0 ? 0 : prevNl + 1
    const nextNl = result.indexOf("\n", pos)
    const le = nextNl < 0 ? result.length : nextNl
    if (result.slice(ls, le).trim()) continue
    if (ls === 0) {
      let end = le
      while (end < result.length && isBreak(result.charCodeAt(end))) end++
      result = result.slice(end)
    } else if (le === result.length) {
      let start = ls
      while (start > 0 && isBreak(result.charCodeAt(start - 1))) start--
      result = result.slice(0, start)
    } else {
      let end = le
      while (end < result.length && isBreak(result.charCodeAt(end))) end++
      result = result.slice(0, ls) + result.slice(end)
    }
  }
  return result
}
