// Pure TypeScript static safety validator for user-supplied lexicon regular expressions (CWE-1333).
// Rejects overly long patterns, lookarounds, backreferences, nested quantifiers, ambiguous/nullable repetitions,
// multiple unbounded quantifiers in sequence, and combinatorial branching blowups before JS RegExp compilation.

export const MAX_PATTERN_LENGTH = 512
const MAX_QUANTIFIER_BOUND = 100
const MAX_GROUP_DEPTH = 16
const MAX_BRANCHING_PRODUCT = 16384

type PatternProblemKind = "empty" | "too-long" | "syntax" | "unsafe"

export interface PatternProblem {
  readonly kind: PatternProblemKind
  readonly message: string
}

interface CharSet {
  readonly all: boolean
  readonly ranges: readonly [number, number][]
}

const EMPTY_SET: CharSet = { all: false, ranges: [] }
const ALL_SET: CharSet = { all: true, ranges: [] }
const DIGIT_SET: CharSet = { all: false, ranges: [[0x30, 0x39]] }
const WORD_SET: CharSet = {
  all: false,
  ranges: [
    [0x30, 0x39],
    [0x41, 0x5a],
    [0x5f, 0x5f],
    [0x61, 0x7a],
  ],
}
const SPACE_SET: CharSet = {
  all: false,
  ranges: [
    [0x09, 0x0d],
    [0x20, 0x20],
    [0xa0, 0xa0],
    [0x3000, 0x3000],
  ],
}

const singleCharSet = (code: number): CharSet => ({ all: false, ranges: [[code, code]] })

const unionCharSets = (sets: readonly CharSet[]): CharSet => {
  const ranges: [number, number][] = []
  for (const s of sets) {
    if (s.all) return ALL_SET
    for (const r of s.ranges) ranges.push(r)
  }
  return ranges.length ? { all: false, ranges } : EMPTY_SET
}

const charSetsOverlap = (a: CharSet, b: CharSet): boolean => {
  if (a.all || b.all) return (a.all && b.all) || (a.all ? b : a).ranges.length > 0
  for (const [a0, a1] of a.ranges) {
    for (const [b0, b1] of b.ranges) if (a0 <= b1 && b0 <= a1) return true
  }
  return false
}

interface NodeStats {
  readonly nullable: boolean
  readonly hasQuantifier: boolean
  readonly hasUnboundedQuantifier: boolean
  readonly hasAmbiguousAlternation: boolean
  readonly firstSet: CharSet
  readonly branching: number
}

const EMPTY_NODE: NodeStats = {
  nullable: true,
  hasQuantifier: false,
  hasUnboundedQuantifier: false,
  hasAmbiguousAlternation: false,
  firstSet: EMPTY_SET,
  branching: 1,
}

const atomNode = (firstSet: CharSet, nullable = false): NodeStats => ({
  nullable,
  hasQuantifier: false,
  hasUnboundedQuantifier: false,
  hasAmbiguousAlternation: false,
  firstSet,
  branching: 1,
})

const clampBranching = (n: number): number => (n > MAX_BRANCHING_PRODUCT + 1 ? MAX_BRANCHING_PRODUCT + 1 : n)

class RegexSafetyParser {
  private pos = 0
  private depth = 0
  private readonly len: number
  problem: string | undefined

  constructor(private readonly src: string) {
    this.len = src.length
  }

  private fail(message: string): NodeStats {
    this.problem ??= message
    this.pos = this.len
    return EMPTY_NODE
  }

  parse(): string | undefined {
    const stats = this.parseAlternation()
    if (!this.problem && stats.branching > MAX_BRANCHING_PRODUCT) {
      this.problem = "unsafe regular expression: pattern is too complex"
    }
    return this.problem
  }

  private parseAlternation(): NodeStats {
    const branches: NodeStats[] = [this.parseSequence()]
    while (!this.problem && this.pos < this.len && this.src.charCodeAt(this.pos) === 0x7c /* | */) {
      this.pos++
      branches.push(this.parseSequence())
    }
    if (this.problem || branches.length === 1) return branches[0]

    let nullable = false
    let hasQuantifier = false
    let hasUnboundedQuantifier = false
    let hasAmbiguousAlternation = false
    let branching = 0
    for (let i = 0; i < branches.length; i++) {
      const b = branches[i]
      if (b.nullable) nullable = true
      if (b.hasQuantifier) hasQuantifier = true
      if (b.hasUnboundedQuantifier) hasUnboundedQuantifier = true
      if (b.hasAmbiguousAlternation) hasAmbiguousAlternation = true
      branching = clampBranching(branching + b.branching)
      if (!hasAmbiguousAlternation) {
        for (let j = i + 1; j < branches.length; j++) {
          if (charSetsOverlap(b.firstSet, branches[j].firstSet)) {
            hasAmbiguousAlternation = true
            break
          }
        }
      }
    }
    if (branching > MAX_BRANCHING_PRODUCT) return this.fail("unsafe regular expression: pattern is too complex")
    return {
      nullable,
      hasQuantifier,
      hasUnboundedQuantifier,
      hasAmbiguousAlternation,
      firstSet: unionCharSets(branches.map((b) => b.firstSet)),
      branching,
    }
  }

  private parseSequence(): NodeStats {
    const terms: NodeStats[] = []
    while (!this.problem && this.pos < this.len) {
      const ch = this.src.charCodeAt(this.pos)
      if (ch === 0x7c /* | */ || ch === 0x29 /* ) */) break
      terms.push(this.parseTerm())
    }
    if (this.problem || !terms.length) return EMPTY_NODE

    let nullable = true
    let hasQuantifier = false
    let hasUnboundedQuantifier = false
    let hasAmbiguousAlternation = false
    let unboundedCount = 0
    let branching = 1
    const firstParts: CharSet[] = []
    let prefixNullable = true

    for (const term of terms) {
      if (prefixNullable) firstParts.push(term.firstSet)
      if (!term.nullable) {
        nullable = false
        prefixNullable = false
      }
      if (term.hasQuantifier) hasQuantifier = true
      if (term.hasUnboundedQuantifier) {
        hasUnboundedQuantifier = true
        unboundedCount++
      }
      if (term.hasAmbiguousAlternation) hasAmbiguousAlternation = true
      branching = clampBranching(branching * term.branching)
    }

    if (unboundedCount >= 2) {
      return this.fail("unsafe regular expression: multiple unbounded quantifiers in sequence are not allowed")
    }
    if (branching > MAX_BRANCHING_PRODUCT) return this.fail("unsafe regular expression: pattern is too complex")
    return {
      nullable,
      hasQuantifier,
      hasUnboundedQuantifier,
      hasAmbiguousAlternation,
      firstSet: unionCharSets(firstParts),
      branching,
    }
  }

  private parseTerm(): NodeStats {
    const atom = this.parseAtom()
    if (this.problem) return EMPTY_NODE
    const quant = this.tryParseQuantifier()
    if (!quant) return atom

    const { min, max } = quant
    if (min > MAX_QUANTIFIER_BOUND || (max !== Infinity && max > MAX_QUANTIFIER_BOUND)) {
      return this.fail("unsafe regular expression: quantifier bound is too large")
    }
    if (min === 1 && max === 1) return atom

    if (max > 1) {
      if (atom.hasQuantifier) return this.fail("unsafe regular expression: nested quantifiers are not allowed")
      if (atom.nullable || atom.hasAmbiguousAlternation) {
        return this.fail("unsafe regular expression: ambiguous repetition is not allowed")
      }
    }

    const branching = clampBranching(atom.branching * (max === Infinity ? 1 : max - min + 1))
    if (branching > MAX_BRANCHING_PRODUCT) return this.fail("unsafe regular expression: pattern is too complex")
    return {
      nullable: min === 0 || atom.nullable,
      hasQuantifier: true,
      hasUnboundedQuantifier: max === Infinity || atom.hasUnboundedQuantifier,
      hasAmbiguousAlternation: atom.hasAmbiguousAlternation,
      firstSet: atom.firstSet,
      branching,
    }
  }

  private parseAtom(): NodeStats {
    const ch = this.src.charCodeAt(this.pos)
    if (ch === 0x5e /* ^ */ || ch === 0x24 /* $ */) {
      this.pos++
      return EMPTY_NODE
    }
    if (ch === 0x2e /* . */) {
      this.pos++
      return atomNode(ALL_SET)
    }
    if (ch === 0x5b /* [ */) return atomNode(this.parseCharClass())
    if (ch === 0x28 /* ( */) return this.parseGroup()
    if (ch === 0x5c /* \ */) return this.parseEscape()
    this.pos++
    return atomNode(singleCharSet(ch))
  }

  private parseGroup(): NodeStats {
    this.pos++ // skip '('
    this.depth++
    if (this.depth > MAX_GROUP_DEPTH) return this.fail("unsafe regular expression: group nesting is too deep")

    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x3f /* ? */) {
      this.pos++
      const next = this.src[this.pos]
      if (next === "=" || next === "!") return this.fail("unsafe regular expression: lookarounds are not allowed")
      if (next === "<") {
        const after = this.src[this.pos + 1]
        if (after === "=" || after === "!") return this.fail("unsafe regular expression: lookarounds are not allowed")
        const close = this.src.indexOf(">", this.pos + 1)
        this.pos = close >= 0 ? close + 1 : this.len
      } else if (next === ":") {
        this.pos++
      } else {
        const colon = this.src.indexOf(":", this.pos)
        if (colon >= 0) this.pos = colon + 1
      }
    }

    const inner = this.parseAlternation()
    if (!this.problem && this.pos < this.len && this.src.charCodeAt(this.pos) === 0x29 /* ) */) this.pos++
    this.depth--
    return inner
  }

  private parseEscape(): NodeStats {
    this.pos++ // skip '\'
    if (this.pos >= this.len) return atomNode(ALL_SET)
    const ch = this.src[this.pos]
    if (ch === "k" && this.src[this.pos + 1] === "<") {
      return this.fail("unsafe regular expression: backreferences are not allowed")
    }
    if ((ch >= "1" && ch <= "9") || (ch === "0" && this.src[this.pos + 1] >= "0" && this.src[this.pos + 1] <= "9")) {
      return this.fail("unsafe regular expression: backreferences are not allowed")
    }
    if (ch === "b" || ch === "B") {
      this.pos++
      return EMPTY_NODE
    }
    return atomNode(this.consumeEscapeAtom())
  }

  private consumeEscapeAtom(): CharSet {
    const ch = this.src[this.pos++]
    if (ch === "d") return DIGIT_SET
    if (ch === "w") return WORD_SET
    if (ch === "s") return SPACE_SET
    if (ch === "D" || ch === "W" || ch === "S") return ALL_SET
    if (ch === "p" || ch === "P") {
      if (this.src[this.pos] === "{") {
        const end = this.src.indexOf("}", this.pos + 1)
        this.pos = end >= 0 ? end + 1 : this.len
      }
      return ALL_SET
    }
    if (ch === "n") return singleCharSet(0x0a)
    if (ch === "r") return singleCharSet(0x0d)
    if (ch === "t") return singleCharSet(0x09)
    if (ch === "f") return singleCharSet(0x0c)
    if (ch === "v") return singleCharSet(0x0b)
    if (ch === "0") return singleCharSet(0x00)
    if (ch === "x") {
      const hex = this.src.slice(this.pos, this.pos + 2)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        this.pos += 2
        return singleCharSet(Number.parseInt(hex, 16))
      }
      return singleCharSet(0x78)
    }
    if (ch === "u") {
      if (this.src[this.pos] === "{") {
        const end = this.src.indexOf("}", this.pos + 1)
        if (end >= 0) {
          const hex = this.src.slice(this.pos + 1, end)
          this.pos = end + 1
          if (/^[0-9a-fA-F]+$/.test(hex)) return singleCharSet(Number.parseInt(hex, 16))
        }
        return ALL_SET
      }
      const hex = this.src.slice(this.pos, this.pos + 4)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        this.pos += 4
        return singleCharSet(Number.parseInt(hex, 16))
      }
      return singleCharSet(0x75)
    }
    if (ch === "c" && this.pos < this.len && /[A-Za-z]/.test(this.src[this.pos])) {
      return singleCharSet(this.src.charCodeAt(this.pos++) % 32)
    }
    return singleCharSet(ch.charCodeAt(0))
  }

  private parseCharClass(): CharSet {
    this.pos++ // skip '['
    let negated = false
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x5e /* ^ */) {
      negated = true
      this.pos++
    }
    const sets: CharSet[] = []
    while (this.pos < this.len && this.src.charCodeAt(this.pos) !== 0x5d /* ] */) {
      const start = this.consumeClassItem()
      if (
        this.pos + 1 < this.len &&
        this.src.charCodeAt(this.pos) === 0x2d /* - */ &&
        this.src.charCodeAt(this.pos + 1) !== 0x5d /* ] */ &&
        !start.all &&
        start.ranges.length === 1 &&
        start.ranges[0][0] === start.ranges[0][1]
      ) {
        this.pos++
        const end = this.consumeClassItem()
        if (!end.all && end.ranges.length === 1 && end.ranges[0][0] === end.ranges[0][1]) {
          const lo = start.ranges[0][0]
          const hi = end.ranges[0][0]
          sets.push({ all: false, ranges: [[Math.min(lo, hi), Math.max(lo, hi)]] })
        } else {
          sets.push(start, singleCharSet(0x2d), end)
        }
      } else {
        sets.push(start)
      }
    }
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x5d /* ] */) this.pos++
    return negated ? ALL_SET : unionCharSets(sets)
  }

  private consumeClassItem(): CharSet {
    if (this.src.charCodeAt(this.pos) === 0x5c /* \ */) {
      this.pos++
      if (this.pos >= this.len) return ALL_SET
      if (this.src[this.pos] === "b") {
        this.pos++
        return singleCharSet(0x08)
      }
      return this.consumeEscapeAtom()
    }
    return singleCharSet(this.src.charCodeAt(this.pos++))
  }

  private tryParseQuantifier(): { readonly min: number; readonly max: number } | undefined {
    if (this.pos >= this.len) return undefined
    const ch = this.src.charCodeAt(this.pos)
    let min: number
    let max: number
    if (ch === 0x2a /* * */) {
      this.pos++
      min = 0
      max = Infinity
    } else if (ch === 0x2b /* + */) {
      this.pos++
      min = 1
      max = Infinity
    } else if (ch === 0x3f /* ? */) {
      this.pos++
      min = 0
      max = 1
    } else if (ch === 0x7b /* { */) {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos))
      if (!match) return undefined
      this.pos += match[0].length
      min = Number.parseInt(match[1], 10)
      max = match[2] === undefined ? min : match[2] === "" ? Infinity : Number.parseInt(match[2], 10)
    } else {
      return undefined
    }
    if (this.pos < this.len && this.src.charCodeAt(this.pos) === 0x3f /* ? */) this.pos++
    return { min, max }
  }
}

/** Validate a lexicon regex pattern for non-emptiness, length, JS syntax, and linear-time safety. */
export const patternProblem = (pattern: string): PatternProblem | undefined => {
  if (!pattern.trim()) return { kind: "empty", message: "empty regular expression" }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { kind: "too-long", message: `regular expression exceeds ${MAX_PATTERN_LENGTH}-character limit` }
  }
  try {
    new RegExp(pattern, "g")
  } catch {
    return { kind: "syntax", message: "invalid regular expression" }
  }
  const unsafe = new RegexSafetyParser(pattern).parse()
  return unsafe ? { kind: "unsafe", message: unsafe } : undefined
}
