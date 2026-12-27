// Fenced code as tokens, synchronously, inside a WebView that should not carry a highlighter's weight. The data formats
// this app writes itself are read by lexers of its own (JSON, YAML, a diff): one pass, each character once, and the
// half-written text a stream leaves colours no further than it will once closed. Programming languages are
// @speed-highlight/core's rule tables (highlight-tables.ts). Either way the tokens' text, joined, is the input; a
// language outside both is one plain token.
//
// A reply's code is read again every frame while it streams, so a reading leaves marks: a place everything before which
// is final, whatever is written next, or whatever is but for one character. `highlighter` keeps the last and reads on
// from there: the same tokens as the whole text read at once, at the cost of the lines still being written.
import { LIBRARY } from "./highlight-tables.ts"

export type TokenKind = "plain" | "key" | "string" | "number" | "keyword" | "comment" | "punct" | "add" | "del" | "meta"
export type Token = { readonly kind: TokenKind; readonly text: string }

/** Where a text is read from: the offset, what its lexer carries there, and the tokens and the open run before it. */
interface Mark {
  readonly at: number
  readonly state: number
  readonly count: number
  readonly kind: TokenKind
  readonly from: number
  readonly unless: string
}
const START: Mark = { at: 0, state: 0, count: 0, kind: "plain", from: 0, unless: "" }

/** The tokens being written: `emit` covers the text from where the last one stopped, joining a run of one kind; `mark`
 *  says that what is covered so far is final, unless one of the characters in `unless` is written next, and `state`
 *  is what the lexer needs to go on from here. */
export type Out = {
  readonly emit: (kind: TokenKind, to: number) => number
  readonly mark: (state?: number, unless?: string) => void
}
export type Lexer = (s: string, out: Out, from: number, state: number) => void

/** The last mark of all, and the last that holds whatever is written. */
interface Marks {
  readonly last: Mark
  readonly sure: Mark
}
const NONE: Marks = { last: START, sure: START }

const sink = (s: string, tokens: Token[], marks: Marks): Out & { readonly done: () => Marks } => {
  let { last, sure } = marks
  let { at: pos, from, kind } = last
  const flush = () => {
    if (pos > from) tokens.push({ kind, text: s.slice(from, pos) })
    from = pos
  }
  return {
    emit: (k, to) => {
      const end = Math.min(to, s.length)
      if (end <= pos) return pos
      if (k !== kind) {
        flush()
        kind = k
      }
      pos = end
      return pos
    },
    mark: (state = 0, unless = "") => {
      last = { at: pos, state, count: tokens.length, kind, from, unless }
      if (!unless) sure = last
    },
    done: () => {
      flush()
      return { last, sure }
    },
  }
}

const words = (s: string): ReadonlySet<string> => new Set(s.split(" "))
const isDigit = (c: number) => c >= 48 && c <= 57
const isIdStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127
const isId = (c: number) => isIdStart(c) || isDigit(c)
const isBlank = (c: number) => c === 32 || c === 9 || c === 13 || c === 12 || c === 11

const eol = (s: string, i: number) => {
  const e = s.indexOf("\n", i)
  return e < 0 ? s.length : e
}
/** Whether a line starts at `i`: every line before it is written, and so is all that its tokens look ahead at. */
const atLine = (s: string, i: number) => i === 0 || s.charCodeAt(i - 1) === 10
/** Past the blanks on this line: where the next character is. */
const skipBlank = (s: string, i: number) => {
  while (i < s.length && isBlank(s.charCodeAt(i))) i++
  return i
}
/** A quoted run from its opening quote at `i`: to its closing quote, or (open) to the end of its line or of the text. */
const quoted = (s: string, i: number, q: number, multiline: boolean, escapes = true) => {
  let j = i + 1
  while (j < s.length) {
    const c = s.charCodeAt(j)
    if (c === 92 && escapes) j += 2
    else if (c === q) return j + 1
    else if (c === 10 && !multiline) return j
    else j++
  }
  return s.length
}
const number = (s: string, i: number, percent = false) => {
  let j = i
  const radix = s.charCodeAt(j) === 48 && /[xXbBoO]/.test(s[j + 1] ?? "")
  if (radix) j += 2
  while (j < s.length) {
    const c = s.charCodeAt(j)
    if (c === 46 && s.charCodeAt(j + 1) === 46) break // a range (0..n), not a fraction
    if (!isId(c) && c !== 46) break
    j += !radix && (c === 101 || c === 69) && /[+-]/.test(s[j + 1] ?? "") && isDigit(s.charCodeAt(j + 2)) ? 3 : 1
  }
  return percent && s.charCodeAt(j) === 37 ? j + 1 : j
}
const ident = (s: string, i: number, dash = false) => {
  let j = i
  while (j < s.length && (isId(s.charCodeAt(j)) || (dash && s.charCodeAt(j) === 45))) j++
  return j
}

// ── JSON ──
const JSON_WORDS = words("true false null NaN Infinity")
const json: Lexer = (s, out, from) => {
  const n = s.length
  let i = from
  while (i < n) {
    if (atLine(s, i)) out.mark()
    const c = s.charCodeAt(i)
    const next = s.charCodeAt(i + 1)
    if (c === 34 || c === 39) {
      const to = quoted(s, i, c, false)
      i = out.emit(s.charCodeAt(skipBlank(s, to)) === 58 ? "key" : "string", to)
    } else if (isDigit(c) || (c === 45 && isDigit(next))) i = out.emit("number", number(s, i + 1))
    else if (c === 47 && next === 47) i = out.emit("comment", eol(s, i))
    else if (c === 47 && next === 42) {
      const e = s.indexOf("*/", i + 2)
      i = out.emit("comment", e < 0 ? n : e + 2)
    } else if (isIdStart(c)) {
      const to = ident(s, i)
      i = out.emit(JSON_WORDS.has(s.slice(i, to)) ? "keyword" : "plain", to)
    } else i = out.emit("{}[],:".includes(s[i]) ? "punct" : "plain", i + 1)
  }
}

// ── YAML, a line at a time ──
const YAML_NUMBER =
  /^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|0x[\da-fA-F_]+|0o[0-7_]+|\.(?:inf|Inf|INF|nan|NaN|NAN))$/
const YAML_WORD = /^(?:true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/
const YAML_INDICATOR = /^[|>][-+0-9]*$/

const yaml: Lexer = (s, out, from, state) => {
  const n = s.length
  let block = from === 0 ? -1 : state // the indent a block scalar's lines must pass; -1: none open
  let i = from
  while (i < n) {
    if (atLine(s, i)) out.mark(block)
    const end = eol(s, i)
    let indent = 0
    while (i + indent < end && s.charCodeAt(i + indent) === 32) indent++
    if (block >= 0 && (indent > block || i + indent === end || skipBlank(s, i) === end)) {
      out.emit("string", end)
    } else {
      block = -1
      block = yamlLine(s, i, end, indent, out)
    }
    i = out.emit("plain", end + 1)
  }
}

/** One line outside a block scalar; returns the indent a block scalar it opens must pass, else -1. */
const yamlLine = (s: string, start: number, end: number, indent: number, out: Out): number => {
  let i = out.emit("plain", start + indent)
  if (i === start && /^(?:---|\.\.\.)(?:[ \t]|$)/.test(s.slice(i, Math.min(end, i + 4)))) i = out.emit("meta", i + 3)
  while (i < end) {
    const c = s.charCodeAt(i)
    if ((c === 45 || c === 63) && (i + 1 === end || isBlank(s.charCodeAt(i + 1)))) {
      i = out.emit("plain", skipBlank(s, out.emit("punct", i + 1)))
    } else break
  }
  const key = yamlKey(s, i, end)
  if (key > i) i = out.emit("punct", out.emit("key", key) + 1)
  let flow = 0
  let fresh = true // at a scalar's start: a lone word there may be a number, a boolean or null
  while (i < end) {
    const c = s.charCodeAt(i)
    const at = i
    if (isBlank(c)) i = out.emit("plain", skipBlank(s, i))
    else if (c === 35 && (at === start || isBlank(s.charCodeAt(at - 1)))) i = out.emit("comment", end)
    else if (c === 34 || c === 39) i = out.emit("string", quoted(s, i, c, false, c === 34))
    else if ((c === 38 || c === 42 || c === 33) && i + 1 < end && !isBlank(s.charCodeAt(i + 1))) {
      let j = i + 1
      while (j < end && !isBlank(s.charCodeAt(j)) && !(flow > 0 && ",[]{}".includes(s[j]))) j++
      i = out.emit("meta", j)
    } else if (flow > 0 || "[]{}".includes(s[i]) ? "[]{},".includes(s[i]) : false) {
      if (c === 91 || c === 123) flow++
      else if (c === 93 || c === 125) flow = Math.max(0, flow - 1)
      i = out.emit("punct", i + 1)
      fresh = true
      continue
    } else {
      let j = i
      while (j < end && !isBlank(s.charCodeAt(j)) && !(flow > 0 && ",[]{}".includes(s[j]))) j++
      const word = s.slice(i, j)
      const after = skipBlank(s, j)
      const last = after === end || s.charCodeAt(after) === 35 || (flow > 0 && ",]}".includes(s[after]))
      if (fresh && last && YAML_INDICATOR.test(word) && flow === 0) {
        out.emit("punct", j)
        out.emit("plain", after)
        if (after < end) out.emit("comment", end)
        return indent
      }
      i = out.emit(
        fresh && last && YAML_NUMBER.test(word)
          ? "number"
          : fresh && last && YAML_WORD.test(word)
            ? "keyword"
            : "plain",
        j,
      )
    }
    if (!isBlank(c)) fresh = false
  }
  return -1
}

/** Where a mapping key at `i` ends (before its ":"), or `i` when the line holds none. */
const yamlKey = (s: string, i: number, end: number): number => {
  const c = s.charCodeAt(i)
  if (c === 34 || c === 39) {
    const to = quoted(s, i, c, false, c === 34)
    const at = skipBlank(s, to)
    return s.charCodeAt(at) === 58 && (at + 1 >= end || isBlank(s.charCodeAt(at + 1))) ? at : i
  }
  if (i >= end || "[]{}#&*!|>%@`,".includes(s[i])) return i
  for (let j = i; j < end; j++) {
    const d = s.charCodeAt(j)
    if (d === 35 && isBlank(s.charCodeAt(j - 1))) return i
    if (d === 58 && (j + 1 >= end || isBlank(s.charCodeAt(j + 1)))) return j
  }
  return i
}

// ── A diff, a line at a time: file headers until the first hunk, then +/- lines ──
const HEADER = /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|Binary files)/
const diff: Lexer = (s, out, from, state) => {
  let i = from
  let hunk = state === 1
  while (i < s.length) {
    out.mark(hunk ? 1 : 0)
    const end = eol(s, i)
    const c = s[i]
    const line = s.slice(i, Math.min(end, i + 16))
    if (line.startsWith("diff ")) hunk = false
    if (line.startsWith("@@")) hunk = true
    const kind: TokenKind =
      line.startsWith("@@") || (!hunk && HEADER.test(line))
        ? "meta"
        : c === "+"
          ? "add"
          : c === "-"
            ? "del"
            : c === "\\"
              ? "comment"
              : "plain"
    out.emit(kind, end)
    i = out.emit("plain", end + 1)
  }
}

const LEXERS = new Map<string, Lexer>()
const family = (names: string, lexer: Lexer) => {
  for (const name of names.split(" ")) LEXERS.set(name, lexer)
}
family("json jsonc json5 jsonl ndjson", json)
family("yaml yml", yaml)
family("diff patch", diff)
for (const [names, lexer] of LIBRARY) family(names, lexer)

/** Reads one text as it is written: each call takes the whole of it so far and gives its tokens, in the language its
 *  fence names (as written: "TS" is ts), plain text for any other. A text that does not carry on from the last, or in
 *  another language, is read from its start. */
export const highlighter = (): ((text: string, lang: string | undefined) => readonly Token[]) => {
  let last = ""
  let read: Lexer | undefined
  let tokens: Token[] = []
  let marks = NONE
  return (text, lang) => {
    const lexer = lang ? LEXERS.get(lang.trim().toLowerCase()) : undefined
    if (lexer !== read || !text.startsWith(last)) marks = NONE
    if (Array.from(marks.last.unless).some((ch) => text.includes(ch, last.length)))
      marks = { last: marks.sure, sure: marks.sure }
    read = lexer
    last = text
    if (!text) return []
    if (!lexer) return [{ kind: "plain", text }]
    const { at, state, count } = marks.last
    tokens = tokens.slice(0, count)
    const out = sink(text, tokens, marks)
    try {
      lexer(text, out, at, state)
    } catch {
      // an engine that gave up on a pattern: what is left is plain
    }
    out.emit("plain", text.length)
    marks = out.done()
    return tokens
  }
}

/** The tokens of a text that is whole. */
export const highlight = (text: string, lang: string | undefined): readonly Token[] => highlighter()(text, lang)
