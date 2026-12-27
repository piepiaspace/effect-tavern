// Programming languages as tokens: @speed-highlight/core's rule tables, one import per language, read by a scan of our
// own over a table's outermost rules (a region inside one, a template's `${}` or a comment's TODO, goes through the
// library's tokenizer). The scan is the library's loop, the same tokens to the character; what it adds is where a text
// still being written may be read again from.
//
// The loop remembers nothing between two outermost tokens: from any place it stands, the text and that place decide
// everything after. So a reading may start again wherever everything before is final, whatever is written next. A place
// is final when all three hold (`settled`, `open`, and a token that runs to the text's end leaves no place behind it):
//   - What a rule looks ahead at has been written. No rule here looks further than two runs of blanks past its own line
//     (`name`, blanks, `=`, blanks, `(a) =>`), so two written lines that hold anything are enough. CSS also looks for
//     the next brace, however far: past the last one written, a place is final until another is.
//   - No token before it could grow. An unclosed `/*`, template or `"""` runs to the text's end, so it is read again
//     from its start until it closes.
//   - Nothing before it is waiting for its end in order to become a token at all: `<script>` with no `</script>`, a
//     Markdown fence, `${` in a shell. Each table names those in `open`, and is read again from the first of them.
import js from "@speed-highlight/core/languages/js.js"
import ts from "@speed-highlight/core/languages/ts.js"
import py from "@speed-highlight/core/languages/py.js"
import bash from "@speed-highlight/core/languages/bash.js"
import go from "@speed-highlight/core/languages/go.js"
import rs from "@speed-highlight/core/languages/rs.js"
import c from "@speed-highlight/core/languages/c.js"
import html from "@speed-highlight/core/languages/html.js"
import ini from "@speed-highlight/core/languages/ini.js"
import java from "@speed-highlight/core/languages/java.js"
import css from "@speed-highlight/core/languages/css.js"
import xml, { name as xmlName } from "@speed-highlight/core/languages/xml.js"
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
import { tokenizer, type ShjGrammar, type ShjLanguageData, type ShjRule } from "@speed-highlight/core/tokenize"
import type { Lexer, Out, TokenKind } from "./highlight.ts"

/** The library's token types as this app's kinds: what a language names takes the name hue, its own words the word hue. */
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
export const kindOf = (type: string | undefined): TokenKind => (type && KIND[type]) || "plain"

/** Every table a fence can name, and the ones those embed (a comment's TODO, a regex's inside, a doc comment, assembly in C). */
export const TABLES: Readonly<Record<string, ShjLanguageData>> = {
  js,
  ts,
  py,
  bash,
  go,
  rs,
  c,
  java,
  html,
  ini,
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

/** The patterns a table takes by name; the library keeps its own to itself. */
const SHARED = {
  num: { type: "num", match: /(\.e?|\b)\d(e[-+]|[\d.oxa-f_])*(\.|\b)/gi },
  str: { type: "str", match: /(["'])(\\[^]|(?!\1)[^\r\n\\])*\1?/g },
  strDouble: { type: "str", match: /"((?!")[^\r\n\\]|\\[^])*"?/g },
} as const

/** The start of the second-to-last written line that holds anything: what stands before it has its lookahead written. */
const settled = (s: string): number => {
  let end = s.lastIndexOf("\n")
  let left = 2
  while (end > 0) {
    const start = s.lastIndexOf("\n", end - 1) + 1
    if (/\S/.test(s.slice(start, end)) && --left === 0) return start
    end = start - 1
  }
  return 0
}

/** A region inside a rule's match, read as the library reads it. */
const nested = (code: string, rule: ShjRule & { expand?: undefined }, at: number, out: Out) => {
  const sub = typeof rule.sub === "function" ? rule.sub(code) : rule.sub
  const read = tokenizer(
    code,
    typeof sub === "string" || typeof rule.sub === "function" ? sub! : (rule as ShjLanguageData),
    (text, type) => {
      at += text.length
      out.emit(kindOf(type), at)
    },
    rule.type,
  )
  let step = read.next()
  while (!step.done) step = read.next(TABLES[step.value])
}

/** What of a table's text is not final though its lines are written: see the head of this file. */
interface Unsettled {
  /** Matches where a construct begins that is no token until its end is written, and its end is not. */
  readonly open?: RegExp
  /** Its rules look ahead to the next of these characters, however far. */
  readonly until?: string
}

const library = (table: ShjGrammar, { open, until }: Unsettled = {}): Lexer => {
  const rules = table.map((rule) => (rule.expand ? SHARED[rule.expand] : rule))
  return (s, out, from) => {
    // each rule's next match, looked for again only once the scan has passed it; Infinity: nowhere further on
    const index = rules.map(() => -1)
    const text = rules.map(() => "")
    const end = rules.map(() => 0)
    let final = settled(s)
    const found = until ? Math.max(...Array.from(until, (ch) => s.lastIndexOf(ch))) : Infinity
    const mark = (at: number) => (at <= found ? out.mark() : out.mark(0, until))
    let opens = open ? -1 : Infinity
    let i = from
    while (i < s.length) {
      let first = -1
      let nearest = Infinity
      for (let k = 0; k < rules.length; k++) {
        if (index[k] < i) {
          const { match } = rules[k]
          match.lastIndex = i
          const m = match.exec(s)
          index[k] = m ? m.index : Infinity
          text[k] = m ? m[0] : ""
          end[k] = match.lastIndex
        }
        nearest = Math.min(nearest, index[k])
        // an empty match is no token, and holds its rule where it is until the scan has passed it
        if (text[k] && (first < 0 || index[k] < index[first])) first = k
      }
      const to = first < 0 ? s.length : index[first]
      if (i <= final) {
        mark(i)
        if (open && opens < i) {
          open.lastIndex = i
          opens = open.exec(s)?.index ?? Infinity
        }
        // plain text up to the next token is final too, as far as no rule is held at an empty match in it
        const plain = Math.min(final, opens, to)
        if (plain > i && plain <= nearest) {
          out.emit("plain", plain)
          mark(plain)
        }
        if (opens <= to) final = -1
      }
      out.emit("plain", to)
      if (first < 0) return
      const rule = rules[first]
      if ("sub" in rule && rule.sub) nested(text[first], rule, to, out)
      else out.emit(kindOf(rule.type), end[first])
      i = end[first]
    }
  }
}

/** A tag, a comment or a section that begins and is not known to be whole. A tag is known to be when each quote in it
 *  closes: one left open may yet take in what follows, `>` and all. `also`: what else of the language is known. */
const openTag = (attribute: string, also: string): RegExp => {
  const value = String.raw`(?:[^"'>\s][^>\s]*|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')`
  const attributes = String.raw`(?:\s+${attribute}(?:\s*=\s*${value})?)*\s*`
  const whole = [
    String.raw`!--[^]*?-->`,
    String.raw`!\[CDATA\[[^]*?\]\]>`,
    also.replaceAll("ATTRIBUTES", () => attributes),
  ].join("|")
  return new RegExp(String.raw`<(?=[/!?]?${xmlName}|!--|!\[)(?!${whole})`, "g")
}
const XML_OPEN = openTag(
  xmlName,
  // a DOCTYPE's quoted names are nothing to this table: it stops at the first quote for good
  String.raw`[/!?]?${xmlName}ATTRIBUTES[/!?]?>|!${xmlName}(?:\s+${xmlName})*\s+["']`,
)
const HTML_OPEN = openTag(
  String.raw`[^\s"'>\\/=]+`,
  String.raw`(style|script)ATTRIBUTES>[^]*?</\1\s*>|![dD][oO][cC][tT][yY][pP][eE](?:"[^"]*"|'[^']*'|[^"'>])*>|` +
    String.raw`(?!(?:style|script)ATTRIBUTES>)[/?]?${xmlName}ATTRIBUTES[/!?]?>`,
)
const SHELL_OPEN = /\$(?:\{[^}]*|\([^)]*)$/g
// `[a]` at the text's end is open too: its `(url)` may be next
const MARKDOWN_OPEN = /^(`{3,})(?!`).*\n(?![^]*?^\1[ \t]*$)|\[[^\]]*(?:\](?:\([^)]*)?)?(?![^])|<[^>]*(?![^])/gm

/** The names a fence gives a language by, and how it is read. */
export const LIBRARY: readonly (readonly [names: string, lexer: Lexer])[] = [
  ["js javascript jsx mjs cjs", library(js)],
  ["ts typescript tsx mts cts", library(ts)],
  ["python py", library(py)],
  ["bash sh shell zsh", library(bash, { open: SHELL_OPEN })],
  ["go golang", library(go)],
  ["rust rs", library(rs)],
  ["c h cpp c++ cc cxx hpp", library(c, { open: /asm\s*\{[^}]*$/g })],
  ["java kotlin kt", library(java)],
  ["css scss less", library(css, { open: /url\([^)]*$/g, until: "{}" })],
  ["html htm vue svelte", library(html, { open: HTML_OPEN })],
  ["xml svg", library(xml, { open: XML_OPEN })],
  ["ini conf", library(ini)],
  ["sql", library(sql)],
  ["toml", library(toml)],
  ["md markdown", library(md, { open: MARKDOWN_OPEN })],
  ["docker dockerfile", library(docker, { open: SHELL_OPEN })],
  ["lua", library(lua, { open: /--\[(=*)\[(?![^]*?\]\1\])/g })],
  ["make makefile", library(make)],
]
