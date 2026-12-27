// Code read as it is written (highlight.ts `highlighter`): however a text is cut into frames, each frame's tokens are
// those of the whole text so far read at once, and those are the library's own; and a frame costs the lines still
// being written, not the block.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { tokenizeWith, type ShjLanguageData } from "@speed-highlight/core/tokenize"
import { Arbitrary, Schema } from "effect"
import { kindOf, TABLES } from "../src/highlight-tables.ts"
import { highlight, highlighter, type Token } from "../src/highlight.ts"

/** What each language opens, closes and looks ahead at, across lines: more of it than any real code has. */
// prettier-ignore
const PIECES = {
  json: ['"', "'", '"a"', ":", ",", "{", "}", "[1]", "//", "/*", "*/", "\\", "-1.5e+3", "true", "0x1F"],
  yaml: ['"a\\\nb"', "a: ", "- ", "|", ">-", "'", '"', "\\", "#", "&b", "*b", "!!str", "{", "}", "[", "]", ",", "12", "null", ":"],
  diff: ["diff --git a b", "@@ -1 +1 @@", "+", "-", "--- a", "+++ b", "index 1", "\\ No newline", "a"],
  js: ["`", "${", "}", "{", "/*", "/**", "*/", "//", "/", "'", '"', "\\", "foo", "(", ")", "=", "=>", ".", "?.", ":", "const", "function", "TODO", "@param", "1.5", "A", "#x", ",", "foo\n", "=\n", "?.\n", "(a) =>"],
  ts: ["`", "${", "}", "{", "/*", "*/", "//", "/", '"', "\\", "foo", "(", ")", "=", "=>", ".", ":", "string", "type", "readonly", "A", "return"],
  py: ['"""', "'''", 'f"""', 'f"', "f'", '"', "'", "{", "}", "{{", "\\", "#", "def", "foo", "(", ")", "@x", "None", "1"],
  bash: ["${", "}", "$(", ")", "$x", "'", '"', "\\", "#", "|", "&&", ";", "echo", "-n", "/usr/bin", "if", "fi", "a", "=", "1"],
  go: ["`", '"', "'", "\\", "/*", "*/", "//", "func", "foo", "(", ")", ":=", "*", "A", "1"],
  rs: ["'a", "'", '"', "\\", "/*", "*/", "//", "foo", "foo\n", "!", "!\n", "(", ")", "fn", "Self", "1.0"],
  c: ["#", "include", " <a>", "asm", "asm {", "{", "}", '"', "'", "\\", "/*", "*/", "//", "foo", "(", ")", "mov", "int", "*"],
  java: ['"""', '"', "'", "\\", "/*", "*/", "//", "foo", "(", ")", "class", "A", "1"],
  css: ["/*", "*/", "{", "}", "url(", ")", "a", ".b", "#c", ":", ";", "'", '"', "\\", "@media", "and", "1px", "#fff", "--x", "!important", "calc("],
  html: ["<", ">", "/>", "</", "<a", "<div", "<style", "<style>", "</style>", "<script>", "</script>", "<!--", "-->", "<!DOCTYPE", "<![CDATA[", "]]>", " b", "=", '"', "'", "\\", "style=", "onclick=", "&amp;", "color", ":", "{", "}", "`", "<?php", "?>"],
  xml: ["<", ">", "/>", "</", "<a", "<!--", "-->", "<!DOCTYPE", "<![CDATA[", "]]>", " b", "=", '"', "'", "\\", "&amp;", "<?xml", "?>", "?", "é"],
  ini: ["[", "]", "a", "=", ";", "#", "b"],
  sql: ["/*", "*/", "--", "'", '"', "\\", "SELECT", "COUNT", "FOR", "EACH", "ROW", "(", ")", "@x", "1", "NULL", "NOT"],
  toml: ['"""', "'''", '"', "'", "\\", "#", "[", "]", "a", "=", "1979-05-27", "inf", "true"],
  md: ["](", "```", "````", "```js", "`", "[", "]", "(", ")", "<", ">", "**", "*", "_", "~~", "#", "# ", "- ", "---", "===", "> ", "a", "const", "'", "1. "],
  docker: ["FROM", "RUN", "${", "}", "$(", ")", "'", '"', "\\", "#", "a", "=", "&&", "-y"],
  lua: ["--", "--[[", "--[==[", "]]", "]==]", "'", '"', "\\", "#!x", "foo", "(", "{", "}", "function", "nil", "1"],
  make: ["a:", ".PHONY:", "#", "$(", ")", "'", '"', "\\", "A", "=", "\t", "endif", "echo", "-n"],
} as const satisfies Record<string, readonly string[]>
type Lang = keyof typeof PIECES
const LANGS = Object.keys(PIECES) as readonly Lang[]
/** The name a fence gives a table by, where it is not the table's own. */
const fence = (lang: Lang) => (lang === "rs" ? "rust" : lang)

const BETWEEN = [" ", "\n", "\n", "\n", "\n  ", "\n\n", "x", "x\n", "x\nx\n", "\r\n", "竹", "😀", "\ud83d"] as const
/** A text of one language's pieces, and the lengths of the frames it is written in. */
const written = (lang: Lang) =>
  Arbitrary.all({
    text: Arbitrary.array(Arbitrary.schema(Schema.Literals([...PIECES[lang], ...BETWEEN])), { maxLength: 60 }).pipe(
      Arbitrary.map((bits) => bits.join("")),
    ),
    lengths: Arbitrary.array(Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))), {
      minLength: 1,
      maxLength: 12,
    }),
  })

/** Each frame in turn, the lengths given over and over. */
const frames = function* (text: string, lengths: readonly number[]) {
  for (let i = 0, at = 0; at < text.length; i++) yield text.slice(0, (at += lengths[i % lengths.length]))
}

/** The library's own reading of a text, its tokens as this app's kinds, a run of one kind joined. */
const byTheLibrary = (text: string, table: ShjLanguageData): readonly Token[] => {
  const out: Token[] = []
  tokenizeWith(
    text,
    table,
    (part, type) => {
      const kind = kindOf(type)
      const last = out.at(-1)
      if (last?.kind === kind) out[out.length - 1] = { kind, text: last.text + part }
      else if (part) out.push({ kind, text: part })
    },
    { languages: TABLES },
  )
  return out
}

for (const lang of LANGS)
  it.prop(
    `${lang}: every frame is the whole text so far, read at once`,
    { case: written(lang) },
    ({ case: { text, lengths } }) => {
      const read = highlighter()
      for (const frame of frames(text, lengths))
        assert.deepEqual(read(frame, fence(lang)), highlight(frame, fence(lang)))
      if (lang in TABLES) assert.deepEqual(highlight(text, fence(lang)), byTheLibrary(text, TABLES[lang]))
    },
    { arbitrary: { runs: 300, size: 60 } }, // `size` is what a text's length grows to: 10 pieces unless it is said
  )

/** Fed a character at a time, each frame's tokens checked on the way: the last frame's. */
const typed = (text: string, lang: string) => {
  const read = highlighter()
  let tokens: readonly Token[] = []
  for (const frame of frames(text, [1])) {
    tokens = read(frame, lang)
    assert.deepEqual(tokens, highlight(frame, lang), JSON.stringify(frame))
  }
  return tokens
}
const of = (tokens: readonly Token[], kind: Token["kind"]) => tokens.filter((t) => t.kind === kind).map((t) => t.text)

it("what runs over lines: a comment, a template and a docstring, closed or not, and a string left open", () => {
  const ts = [
    "/* one",
    " * two */",
    "const a = `x ${b +",
    "  1} y",
    "z`",
    'const c = "left open',
    "const d = 1",
    "const e = 2",
    "/* never",
    "closed",
  ].join("\n")
  const tokens = typed(ts, "ts")
  assert.deepEqual(of(tokens, "comment"), ["/* one\n * two */", "/* never\nclosed"])
  assert.deepEqual(of(tokens, "string"), ["`x ", " y\nz`", '"left open'])
  const py = 'def f():\n  """a\n\n  b"""\n  x = 1\n  y = 2\n  z = 3\n"""open\n'
  assert.deepEqual(of(typed(py, "py"), "comment"), ['"""a\n\n  b"""', '"""open\n'])
})

it("what is decided lines later: a name by its arrow, a selector by its brace, a tag by its end, a key by its colon", () => {
  assert.deepEqual(of(typed("foo\n\n=\n\n(a) => 1\n", "ts"), "key"), ["foo"])
  assert.deepEqual(of(typed("foo\n!\n(1)\n", "rust"), "key"), ["foo"])
  assert.deepEqual(of(typed("nav\n,\nul\n,\nol\n{\n}\n", "css"), "keyword"), ["nav", "ul", "ol"])
  assert.deepEqual(of(typed('<a\n\n\nb="1"\n\n\nc\n>\n', "html"), "string"), ['"1"'])
  assert.deepEqual(of(typed('"a\\\nb" : 1\n', "yaml"), "key"), ['"a\\\nb" '])
})

it("what turns only at its end: a page's script and style, Markdown's fences, a long comment in Lua, a shell's braces", () => {
  const page =
    "<style>\na { color: red }\n</style>\n<p>\n\nif\n</p>\n<script>\nif (a) {\n  b()\n}\n</script>\n<p>if</p>\n"
  assert.deepEqual(of(typed(page, "html"), "keyword"), ["a", "if"])
  const notes = "# a\n\n```js\nif (a)\n\nb()\n```\n\nif\n\n```py\ndef f():\n  pass\n\n```\n"
  assert.deepEqual(of(typed(notes, "md"), "key"), ["b", "f"])
  assert.deepEqual(of(typed("a = 1\n--[[ x\ny\nz\n]]\nb = 2\n", "lua"), "comment"), ["--[[ x\ny\nz\n]]"])
  assert.equal(of(typed("echo\n${a\nb\nc\n}\n", "bash"), "key").at(-1), "${a\nb\nc\n}")
})

it("a text that is another text, or in another language, is read from its start", () => {
  const read = highlighter()
  const code = "a: 1\nb: 2\nc: 3\nd: 4\n"
  for (const [text, lang] of [
    [code, "yaml"],
    [code, "ts"],
    [code + "e: 5\n", "ts"],
    [code + "e: 5\n", undefined],
    [code + "e: 5\nf: 6\n", "yaml"],
    [code.slice(0, 12), "yaml"],
    ["x" + code, "yaml"],
    ["", "yaml"],
    [code, "YAML"],
  ] as const)
    assert.deepEqual(read(text, lang), highlight(text, lang), `${lang}: ${text}`)
})

const BLOCK: Partial<Record<Lang, string>> = {
  json: '{ "name": "a", "at": [1, true] },\n',
  yaml: "- name: 阿青 # who\n  text: |\n    line\n",
  diff: "@@ -1 +1 @@\n-old\n+new\n same\n",
  ts: "/** Adds. */\nexport const add = (a: number, b = `${1}`) => {\n  return a + b // ok\n}\n",
  py: 'def add(a, b=f"{1}"):\n    """Adds."""\n    return a + b  # ok\n',
  bash: 'for f in "$HOME"/*; do\n  echo "${f}" $(ls) # ok\ndone\n',
  css: ".card > a:hover {\n  color: #fff; /* ok */\n  background: url(a.png);\n}\n",
  html: '<div class="card" hidden>\n  <a href="#x">text &amp; more</a>\n</div>\n',
  md: "## Part\n\n- one [link](x) and `code`\n\n```js\nadd(1)\n```\n",
}
it("the next lines of a long block make only its last tokens anew", () => {
  for (const [lang, block] of Object.entries(BLOCK)) {
    const text = block.repeat(Math.ceil(20_000 / block.length))
    const read = highlighter()
    const before = new Set(read(text, lang))
    const after = read(text + block, lang)
    const anew = after.filter((t) => !before.has(t)).length
    assert.ok(anew < 4 * highlight(block, lang).length + 4, `${lang}: ${anew} of ${after.length}`)
  }
})
