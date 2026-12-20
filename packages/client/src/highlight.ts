// Fenced code as tokens, synchronously: a reply's code re-highlights every frame while it streams, inside a WebView
// that should not carry a highlighter's weight. The data formats this app writes itself are read by lexers of its own
// (JSON, YAML, a diff): one pass, each character once, and the half-written text a stream leaves colours no further
// than it will once closed. Programming languages are @speed-highlight/core's rule tables, one import per language,
// read through its tokenizer. Either way the tokens' text, joined, is the input; a language outside both is one plain
// token.
import js from "@speed-highlight/core/languages/js.js"
import ts from "@speed-highlight/core/languages/ts.js"
import py from "@speed-highlight/core/languages/py.js"
import bash from "@speed-highlight/core/languages/bash.js"
import go from "@speed-highlight/core/languages/go.js"
import rs from "@speed-highlight/core/languages/rs.js"
import c from "@speed-highlight/core/languages/c.js"
import java from "@speed-highlight/core/languages/java.js"
import css from "@speed-highlight/core/languages/css.js"
import xml from "@speed-highlight/core/languages/xml.js"
import sql from "@speed-highlight/core/languages/sql.js"
import toml from "@speed-highlight/core/languages/toml.js"
import md from "@speed-highlight/core/languages/md.js"
import docker from "@speed-highlight/core/languages/docker.js"
import lua from "@speed-highlight/core/languages/lua.js"
import make from "@speed-highlight/core/languages/make.js"
import todo from "@speed-highlight/core/languages/todo.js"
import regex from "@speed-highlight/core/languages/regex.js"
import jsdoc from "@speed-highlight/core/languages/jsdoc.js"
import asm from "@speed-highlight/core/languages/asm.js"
import { tokenizeWith, type ShjLanguageData } from "@speed-highlight/core/tokenize"

export type TokenKind = "plain" | "key" | "string" | "number" | "keyword" | "comment" | "punct" | "add" | "del" | "meta"
export type Token = { readonly kind: TokenKind; readonly text: string }

/** The tokens being written: `emit` covers the text from where the last one stopped, joining a run of one kind. */
type Out = { readonly emit: (kind: TokenKind, to: number) => number; readonly done: () => Token[] }
type Lexer = (s: string, out: Out) => void

const sink = (s: string): Out => {
  const tokens: Token[] = []
  let pos = 0
  let from = 0
  let kind: TokenKind = "plain"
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
    done: () => {
      flush()
      return tokens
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
const json: Lexer = (s, out) => {
  const n = s.length
  let i = 0
  while (i < n) {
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

const yaml: Lexer = (s, out) => {
  const n = s.length
  let block = -1 // the indent a block scalar's lines must pass; -1: none open
  let i = 0
  while (i < n) {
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
const diff: Lexer = (s, out) => {
  let i = 0
  let hunk = false
  while (i < s.length) {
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

// ── Programming languages: @speed-highlight/core's rule tables, read through its tokenizer ──
/** The library's token types as this file's kinds: what a language names takes the name hue, its own words the word hue. */
const KIND: Readonly<Record<string, TokenKind>> = {
  kwd: "keyword",
  bool: "keyword",
  num: "number",
  str: "string",
  cmnt: "comment",
  oper: "punct",
  var: "key",
  func: "key",
  type: "meta",
  class: "meta",
  section: "meta",
  esc: "meta",
}
/** Every table a fence can name, and the ones those embed (a comment's TODO, a regex's inside, a doc comment, assembly in C). */
const TABLES: Readonly<Record<string, ShjLanguageData>> = {
  js,
  ts,
  py,
  bash,
  go,
  rs,
  c,
  java,
  css,
  xml,
  sql,
  toml,
  md,
  docker,
  lua,
  make,
  todo,
  regex,
  jsdoc,
  asm,
}
/** The tables are regular expressions tried from each position, and text built against one (a run of unclosed
 *  quotes, a line with no end) costs the square of its length: measured, every table kept here reads 20,000 such
 *  characters within a frame or two, so a longer text stays plain rather than be allowed to stall a stream. HTML's
 *  and INI's own tables fail that measure and are left out; markup is read as XML. */
const LIBRARY_LIMIT = 20_000
const library =
  (table: ShjLanguageData): Lexer =>
  (s, out) => {
    if (s.length > LIBRARY_LIMIT) return
    let at = 0
    tokenizeWith(
      s,
      table,
      (text, type) => {
        at += text.length
        if (text) out.emit((type && KIND[type]) || "plain", at)
      },
      { languages: TABLES },
    )
  }

const LEXERS = new Map<string, Lexer>()
const family = (names: string, lexer: Lexer) => {
  for (const name of names.split(" ")) LEXERS.set(name, lexer)
}
family("json jsonc json5 jsonl ndjson", json)
family("yaml yml", yaml)
family("diff patch", diff)
family("js javascript jsx mjs cjs", library(js))
family("ts typescript tsx mts cts", library(ts))
family("python py", library(py))
family("bash sh shell zsh", library(bash))
family("go golang", library(go))
family("rust rs", library(rs))
family("c h cpp c++ cc cxx hpp", library(c))
family("java kotlin kt", library(java))
family("css scss less", library(css))
family("xml svg html htm vue svelte", library(xml))
family("sql", library(sql))
family("toml", library(toml))
family("md markdown", library(md))
family("docker dockerfile", library(docker))
family("lua", library(lua))
family("make makefile", library(make))

/** The tokens of `text` in the language its fence names (as written: "TS" is ts); plain text for any other, and for
 *  a text a table could not be read through. */
export const highlight = (text: string, lang: string | undefined): readonly Token[] => {
  if (!text) return []
  const lexer = lang ? LEXERS.get(lang.trim().toLowerCase()) : undefined
  if (!lexer) return [{ kind: "plain", text }]
  const out = sink(text)
  try {
    lexer(text, out)
  } catch {
    return [{ kind: "plain", text }]
  }
  out.emit("plain", text.length)
  return out.done()
}
