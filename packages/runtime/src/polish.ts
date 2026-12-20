// The polish engine (issues #3, #267, #320): code finds sentences/spans of a turn's prose that hit the lexicon or
// repeat across recent turns, so one targeted call can rewrite those and nothing else. Pure: no model, no session.
// Each lexicon entry's `pattern` is a standard JS RegExp (plain text is valid RegExp), scanned per unmasked narration
// segment inside each sentence so matches never cross sentence bounds or enter dialogue (「」, 『』, “”, ‘’). Short
// mid-sentence scare-quotes (“异常”) remain visible. A hit marks its whole sentence with exact coordinates into the
// prose, and adjacent hit sentences in the same paragraph can be merged into one `<target>` sentence group.
import { Schema } from "effect"

export const POLISH_TAGS = ["cliche", "filler", "density", "tone"] as const
export const PolishTag = Schema.Literals(POLISH_TAGS)
export type PolishTag = typeof PolishTag.Type

export const BUILTIN_TAGS = [...POLISH_TAGS, "echo"] as const
export type BuiltinTag = (typeof BUILTIN_TAGS)[number]

/** Canonical rewrite instructions for each closed polish tag, deduplicated once into `<guide>`. */
export const POLISH_GUIDE: Readonly<Record<BuiltinTag, string>> = {
  cliche:
    "套路表达、陈词比喻或八股句式：改用贴合当下情境与人物性格的具体细节或自然句式重写，勿换用其他常见套路微表情或陈词比喻。",
  filler: "冗余填充动作或注水垫词：直接删去或并入相邻动作；若整句纯属注水、不含剧情事实或新信息，可返回空串。",
  density: "修饰词或标点过密：直接删去多余修饰或改用自然标点断句，让句子更利落，勿替换为同类修饰词或连接词。",
  tone: "时代或画风违和用语：替换为符合设定背景、世界观与叙述口吻的自然用语，保持原意与事实不变。",
  echo: "近几轮反复出现过的描写词块：换用贴合当下动作的简练表达或直接略去，保留人称与设定事实。",
}

/** Resolve a lexicon rule's effective tag when omitted (`density` for frequency-capped rules, `cliche` otherwise). */
export const defaultTag = (rule: { tag?: PolishTag | undefined; max?: number | undefined }): PolishTag =>
  rule.tag ?? (rule.max !== undefined && rule.max > 0 ? "density" : "cliche")

export const Entry = Schema.Struct({
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  pattern: Schema.String,
  tag: Schema.optionalKey(PolishTag),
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

/** A span to polish: `text.slice(start, end)` is the sentence/group/paragraph, `hits` the matched runs,
 *  `tags` the closed rewrite strategy tags, and `notes` optional semantic judge criteria. */
export interface Target {
  id: string
  start: number
  end: number
  hits: string[]
  tags: BuiltinTag[]
  notes?: string[]
}

export const FLOOR = 200 // default minimum prose length worth a polish call (overridable via `minLength`)
export const ECHO_MIN_TURNS = 3
export const MAX_TARGETS = 8 // soft per-turn target budget so polish stays a fast, localized edit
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
const ALT_GROUP = /\(([^()|]+(?:\|[^()|]+)+)\)/g
const LEGACY_WILDCARD = `.{0,${RUN}}?`

/** Convert a legacy pre-v22 wildcard pattern (`*` + simple `(a|b)` alternation) into standard JS RegExp. */
export const migrateWildcardPattern = (pattern: string): string => {
  const convertSegment = (seg: string) => seg.split("*").map(escapeLiteral).join(LEGACY_WILDCARD)
  let out = ""
  let last = 0
  ALT_GROUP.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ALT_GROUP.exec(pattern)) !== null) {
    if (m.index > last) out += convertSegment(pattern.slice(last, m.index))
    out += `(${m[1].split("|").map(convertSegment).join("|")})`
    last = m.index + m[0].length
  }
  if (last < pattern.length) out += convertSegment(pattern.slice(last))
  return out
}

/** Compile a standard JS RegExp pattern with bounded cache; returns `null` for empty or invalid syntax. */
const compileCache = new Map<string, RegExp | null>()

const compile = (pattern: string): RegExp | null => {
  if (!pattern.trim()) return null
  if (compileCache.has(pattern)) return compileCache.get(pattern)!
  let re: RegExp | null
  try {
    re = new RegExp(pattern, "g")
  } catch {
    re = null
  }
  if (compileCache.size >= CACHE_LIMIT) {
    const oldest = compileCache.keys().next().value
    if (oldest !== undefined) compileCache.delete(oldest)
  }
  compileCache.set(pattern, re)
  return re
}

/** Whether `pattern` is a non-empty, syntactically valid JS RegExp. */
export const isValidPattern = (pattern: string): boolean => compile(pattern) !== null

const forEachNarrationSegment = (
  masked: string,
  start: number,
  end: number,
  onHidden: ((from: number, to: number) => void) | undefined,
  onSegment: (from: number, to: number) => void,
) => {
  let pos = start
  while (pos < end) {
    if (masked.charCodeAt(pos) === 0) {
      let hEnd = pos + 1
      while (hEnd < end && masked.charCodeAt(hEnd) === 0) hEnd++
      onHidden?.(pos, hEnd)
      pos = hEnd
      continue
    }
    let segEnd = pos + 1
    while (segEnd < end && masked.charCodeAt(segEnd) !== 0) segEnd++
    onSegment(pos, segEnd)
    pos = segEnd
  }
}

export interface PreviewSegment {
  readonly text: string
  readonly hit: boolean
}

/** Exact full-text highlight segments for a single rule against sample prose: preserves every character 1:1 for
 *  in-place backdrop highlighting, marking only matched tokens inside sentences flagged by `scan` (respecting
 *  dialogue masking, inline scare-quotes, and optional `max` density caps). */
export const scanPreview = (text: string, rule: Rule): PreviewSegment[] => {
  if (!text) return []
  const re = compile(rule.pattern)
  if (!re) return [{ text, hit: false }]
  const targets = scan(text, [rule], 0)
  if (!targets.length) return [{ text, hit: false }]
  const { masked } = parseProse(text)
  const parts: PreviewSegment[] = []
  let cursor = 0
  for (const t of targets) {
    if (t.start > cursor) parts.push({ text: text.slice(cursor, t.start), hit: false })
    forEachNarrationSegment(
      masked,
      t.start,
      t.end,
      (from, to) => parts.push({ text: text.slice(from, to), hit: false }),
      (from, to) => {
        const seg = masked.slice(from, to)
        re.lastIndex = 0
        let at = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(seg)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++
            continue
          }
          if (m.index > at) parts.push({ text: text.slice(from + at, from + m.index), hit: false })
          parts.push({ text: text.slice(from + m.index, from + m.index + m[0].length), hit: true })
          at = m.index + m[0].length
        }
        if (at < seg.length) parts.push({ text: text.slice(from + at, to), hit: false })
      },
    )
    cursor = t.end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts
}

/** The sentences of `text` that hit `lexicon` outside dialogue, as targets `hit-1`, `hit-2`, … in document order.
 *  Each active rule's standard RegExp runs on the dialogue-free narration segments of each sentence span, so matches
 *  never cross sentence boundaries or enter dialogue. When a rule has a density ceiling `max` (hits per 1000 chars)
 *  and exceeds it, the first `floor(max * len / 1000)` natural occurrences are kept untouched. */
export const scan = (text: string, lexicon: readonly Rule[], floor = FLOOR): Target[] => {
  if (text.length < floor) return []
  const rules = lexicon.filter((e) => e.enabled !== false && e.pattern.trim())
  if (!rules.length) return []

  const { spans, masked } = parseProse(text)
  if (!spans.length) return []

  // Extract dialogue-free narration segments per sentence span without `split(HIDDEN)` (which allocates millions of
  // empty strings on dialogue-heavy prose, #254).
  const segmentsBySpan: string[][] = spans.map(([start, end]) => {
    const segs: string[] = []
    forEachNarrationSegment(masked, start, end, undefined, (from, to) => segs.push(masked.slice(from, to)))
    return segs
  })

  const bySpan = new Map<number, { hits: string[]; tags: BuiltinTag[] }>()

  for (const rule of rules) {
    const re = compile(rule.pattern)
    if (!re) continue
    const valid: { sIdx: number; text: string }[] = []
    for (let sIdx = 0; sIdx < segmentsBySpan.length; sIdx++) {
      const segs = segmentsBySpan[sIdx]
      for (let j = 0; j < segs.length; j++) {
        const seg = segs[j]
        re.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(seg)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++
            continue
          }
          valid.push({ sIdx, text: m[0] })
        }
      }
    }
    if (!valid.length) continue

    let startAt = 0
    if (rule.max !== undefined) {
      if (valid.length * 1000 <= rule.max * text.length) continue
      startAt = Math.floor((rule.max * text.length) / 1000)
    }

    const tag = defaultTag(rule)
    for (let k = startAt; k < valid.length; k++) {
      const { sIdx: idx, text: hitText } = valid[k]
      let bucket = bySpan.get(idx)
      if (!bucket) {
        bucket = { hits: [], tags: [] }
        bySpan.set(idx, bucket)
      }
      bucket.hits.push(hitText)
      if (!bucket.tags.includes(tag)) bucket.tags.push(tag)
    }
  }

  if (!bySpan.size) return []
  const out: Target[] = []
  for (let i = 0; i < spans.length; i++) {
    const bucket = bySpan.get(i)
    if (!bucket) continue
    const [start, end] = spans[i]
    out.push({ id: `hit-${out.length + 1}`, start, end, hits: bucket.hits, tags: bucket.tags })
  }
  return out
}

const cloneTarget = (t: Target, id: string): Target => ({
  id,
  start: t.start,
  end: t.end,
  hits: [...t.hits],
  tags: [...t.tags],
  ...(t.notes?.length ? { notes: [...t.notes] } : {}),
})

/** Merge adjacent or overlapping targets within the same paragraph (no newline between them, only whitespace or overlap)
 *  into sentence-group targets so the polish model can restructure rhythm cleanly without splitting related slop (#267). */
export const mergeTargets = (text: string, targets: readonly Target[]): Target[] => {
  if (targets.length <= 1) return targets.map((t, i) => cloneTarget(t, `hit-${i + 1}`))
  const sorted = [...targets].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Target[] = [cloneTarget(sorted[0], "hit-1")]
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]
    const cur = sorted[i]
    const overlap = cur.start <= prev.end
    const gap = overlap ? "" : text.slice(prev.end, cur.start)
    if (overlap || (!gap.includes("\n") && gap.trim() === "")) {
      if (cur.end > prev.end) prev.end = cur.end
      for (const h of cur.hits) if (!prev.hits.includes(h)) prev.hits.push(h)
      for (const tag of cur.tags) if (!prev.tags.includes(tag)) prev.tags.push(tag)
      if (cur.notes?.length) {
        prev.notes ??= []
        for (const n of cur.notes) if (!prev.notes.includes(n)) prev.notes.push(n)
      }
    } else {
      merged.push(cloneTarget(cur, `hit-${merged.length + 1}`))
    }
  }
  return merged
}

const targetTier = (t: Target): number => {
  if (t.notes?.length) return 4
  if (t.tags.some((tag) => tag === "cliche" || tag === "filler" || tag === "tone")) return 3
  if (t.tags.includes("density") || t.hits.length >= 2) return 2
  return 1
}

/** Cap a turn's targets to the highest-value `limit` spans (judges > zero-tolerance > density/multi-hit echo > isolated echo),
 *  returning them in document order so polish stays a fast localized edit rather than a full-turn rewrite. */
export const selectTargets = (targets: readonly Target[], limit = MAX_TARGETS): Target[] => {
  if (targets.length <= limit) return targets.map((t, i) => cloneTarget(t, `hit-${i + 1}`))
  const ranked = targets.map((t, index) => ({ t, index, tier: targetTier(t), hits: t.hits.length }))
  ranked.sort((a, b) => b.tier - a.tier || b.hits - a.hits || a.index - b.index)
  const kept = ranked.slice(0, limit).sort((a, b) => a.index - b.index)
  return kept.map((x, i) => cloneTarget(x.t, `hit-${i + 1}`))
}

/** Deduplicated rewrite guide lines for the `<guide>` block: one line per active built-in tag plus any semantic judge notes. */
export const guideOf = (targets: readonly Target[]): string[] => {
  const activeTags = new Set<BuiltinTag>()
  const notes: string[] = []
  for (const t of targets) {
    for (const tag of t.tags) activeTags.add(tag)
    if (t.notes) {
      for (const n of t.notes) if (!notes.includes(n)) notes.push(n)
    }
  }
  const lines: string[] = []
  for (const tag of BUILTIN_TAGS) {
    if (activeTags.has(tag)) lines.push(`- ${tag}: ${POLISH_GUIDE[tag]}`)
  }
  for (const n of notes) lines.push(`- ${n}`)
  return lines
}

// High-frequency Chinese functional particles: trimmed from echo phrase boundaries and excluded from content count
// so grammar skeletons (`的时候`, `了一下`) and edge fragments (`的奶白色`, `严丝合缝地`) are never emitted raw.
const PARTICLES = new Set(
  "的得地了着过在是不有这那他她它我你一上下里来去到把被让给对和与就也都很太又还而但可会能要已自无只才却将仍正最更从向往为因以之于其所并或且若如",
)
const contentChars = (s: string): number => {
  let n = 0
  for (const ch of s) if (!PARTICLES.has(ch)) n++
  return n
}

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
  const { window = 5, minTurns = ECHO_MIN_TURNS, minLen = 4, floor = FLOOR, whitelist = [] } = options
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
      let trimStart = i
      let trimEnd = end
      while (trimStart < trimEnd && PARTICLES.has(run[trimStart])) trimStart++
      while (trimEnd > trimStart && PARTICLES.has(run[trimEnd - 1])) trimEnd--
      const phrase = run.slice(trimStart, trimEnd)
      if (phrase.length >= minLen && contentChars(phrase) >= 2) {
        const absStart = runStart + trimStart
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
    out.push({ id: `hit-${out.length + 1}`, start, end, hits, tags: ["echo"] })
  }
  return out
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** The prose as polish reads it: every target span wrapped in `<target id tags judges hits>`. */
export const marked = (text: string, targets: readonly Target[]) => {
  const parts: string[] = []
  let at = 0
  for (const t of targets) {
    const judges = t.notes?.length ? t.notes.map((n) => n.split("：")[0]).filter(Boolean) : []
    parts.push(
      text.slice(at, t.start),
      `<target id="${t.id}"${t.tags.length ? ` tags="${t.tags.join(",")}"` : ""}${judges.length ? ` judges="${escapeAttr(judges.join("、"))}"` : ""} hits="${escapeAttr(t.hits.join("、"))}">`,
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
  out: Readonly<Record<string, string | undefined>>,
  { allowDelete = true }: { allowDelete?: boolean } = {},
) => {
  if (!targets.length) return text
  const hasBlank = allowDelete && targets.some((t) => out[t.id]?.trim() === "")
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
