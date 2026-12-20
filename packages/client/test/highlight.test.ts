// The code tokenizer (highlight.ts): whatever a stream has written so far, in any language, comes back whole as
// tokens; the app's own data formats (JSON, YAML, a diff) are marked exactly, a programming language by the library's
// tables, and a half-written string or comment colours no further than its own line or the text's end.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { highlight, type Token } from "../src/highlight.ts"

const LANGS = [
  "json",
  "yaml",
  "diff",
  "ts",
  "tsx",
  "js",
  "go",
  "rust",
  "java",
  "c",
  "css",
  "scss",
  "python",
  "bash",
  "toml",
  "html",
  "xml",
  "sql",
  "md",
  "docker",
  "lua",
  "make",
]

/** Text dense in what opens and closes a lexer's states, and any other text between. */
const code = Arbitrary.array(
  Arbitrary.schema(
    Schema.Union([
      Schema.Literals([
        '"',
        "'",
        "`",
        "${",
        "}",
        "{",
        "[",
        "]",
        "/*",
        "*/",
        "//",
        "#",
        "\\",
        "\n",
        "\n  ",
        "\t",
        " ",
        ": ",
        "- ",
        "|",
        ">-",
        "&a",
        "*a",
        "!!str",
        "@@ -1 +1 @@",
        "+",
        "-",
        "---",
        "@x",
        "$x",
        "0x1F",
        "1.5e3",
        "true",
        "const",
        "a",
        "竹",
        "😀",
        "\ud83d",
        "=",
      ]),
      Schema.String.check(Schema.isMaxLength(6)),
    ]),
  ),
  { maxLength: 40 },
).pipe(Arbitrary.map((units) => units.join("")))

const kinds = (text: string, lang: string) =>
  highlight(text, lang).map((t) => (t.kind === "plain" ? t.text : `${t.kind}:${t.text}`))
const of = (tokens: readonly Token[], kind: Token["kind"]) => tokens.filter((t) => t.kind === kind).map((t) => t.text)

it.prop(
  "the tokens give the text back, in every family and in none, with no empty token and no two alike side by side",
  { text: code, at: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: LANGS.length }))) },
  ({ text, at }) => {
    const tokens = highlight(text, LANGS[at] ?? "brainfuck")
    assert.equal(tokens.map((t) => t.text).join(""), text)
    assert.ok(tokens.every((t, i) => t.text.length > 0 && t.kind !== tokens[i - 1]?.kind))
  },
  { arbitrary: { runs: 1000 } },
)

it("one pass: text built to make a lexer look ahead again and again is read in about the time it takes to copy", () => {
  const traps = [
    ["json", '"'.repeat(200_000)],
    ["ts", "/*".repeat(10_000)],
    ["ts", "`${".repeat(6_600)],
    ["go", "/*".repeat(10_000)],
    ["css", "a \n".repeat(6_600)],
    ["css", "<a ".repeat(6_600)],
    ["bash", "`${".repeat(6_600)],
    ["bash", "'".repeat(20_000)],
    ["html", "<a ".repeat(6_600)],
    ["md", "[a\n".repeat(6_600)],
    ["toml", "[a\n".repeat(6_600)],
    ["python", '"""'.repeat(6_600)],
    ["ts", "/*".repeat(100_000)],
    ["yaml", "a: |\n".repeat(40_000)],
    ["yaml", "k".repeat(200_000) + ":"],
    ["yaml", "- - - ".repeat(40_000)],
    ["diff", "+\n".repeat(100_000)],
  ] as const
  for (const [lang, text] of traps) {
    const start = performance.now()
    const tokens = highlight(text, lang)
    const ms = performance.now() - start
    assert.equal(tokens.map((t) => t.text).join("").length, text.length, lang)
    assert.ok(ms < 1500, `${lang} took ${Math.round(ms)}ms on ${text.length} characters`)
  }
})

it("YAML: keys, sequences, anchors, tags, comments, scalars that are numbers or words, and a block scalar's lines", () => {
  const text =
    "# card\nname: 阿青 # who\nage: 12\ntags: [a, b]\nbase: &b\n  hp: 3\nhero:\n  <<: *b\n  - !!str 1\nopening: |-\n  夜里，\n\n  key: not a key\nnext: null\nurl: http://x.y:80\n"
  const tokens = highlight(text, "yaml")
  assert.deepEqual(of(tokens, "key"), ["name", "age", "tags", "base", "hp", "hero", "<<", "opening", "next", "url"])
  assert.deepEqual(of(tokens, "comment"), ["# card", "# who"])
  assert.deepEqual(of(tokens, "meta"), ["&b", "*b", "!!str"])
  assert.deepEqual(of(tokens, "number"), ["12", "3"])
  assert.deepEqual(of(tokens, "keyword"), ["null"])
  assert.deepEqual(of(tokens, "string"), ["  夜里，", "  key: not a key"])
  assert.deepEqual(kinds("a: 1 2\nb: true story", "yaml"), [
    "key:a",
    "punct::",
    " 1 2\n",
    "key:b",
    "punct::",
    " true story",
  ])
})

it("JSON: a string before a colon is a key, the words are true, false and null", () => {
  assert.deepEqual(kinds('{"a": [1, -2.5e3, true, null, "x"]}', "json"), [
    "punct:{",
    'key:"a"',
    "punct::",
    " ",
    "punct:[",
    "number:1",
    "punct:,",
    " ",
    "number:-2.5e3",
    "punct:,",
    " ",
    "keyword:true",
    "punct:,",
    " ",
    "keyword:null",
    "punct:,",
    " ",
    'string:"x"',
    "punct:]}",
  ])
})

it("programming languages read through the library's tables: its words, strings, comments and numbers, a regex that swallows no line", () => {
  const ts = highlight('const re = /"x: y/g; const t = `a${n.type + 1}b` // ok', "ts")
  assert.deepEqual(
    of(ts, "keyword").filter((w) => w === "const"),
    ["const", "const"],
  )
  assert.deepEqual(of(ts, "string"), ["`a", "b`"])
  assert.deepEqual(of(ts, "number"), ["1"])
  assert.deepEqual(of(ts, "comment"), ["// ok"])
  assert.ok(!of(ts, "keyword").includes("type"))
  assert.deepEqual(of(highlight('@dec\ndef f(): return "d" # c', "python"), "keyword"), ["def", "return"])
  assert.deepEqual(of(highlight('echo "$A" ${B} # c', "bash"), "comment"), ["# c"])
  assert.deepEqual(of(highlight("[server]\nport = 80 # c", "toml"), "key"), ["port"])
  assert.deepEqual(of(highlight('func main() { s := "a" }', "go"), "string"), ['"a"'])
  assert.deepEqual(of(highlight("SELECT a FROM t", "sql"), "keyword"), ["SELECT", "FROM"])
  assert.deepEqual(of(highlight('<a href="x">t</a>', "html"), "string"), ['"x"'])
})

it("half-written: an open string stops at its line, an open comment or template runs to the end, as it will once closed", () => {
  assert.deepEqual(of(highlight('x = "abc\ny = 1', "ts"), "string"), ['"abc'])
  assert.deepEqual(kinds("a /* b\nc", "ts"), ["a ", "comment:/* b\nc"])
  assert.deepEqual(of(highlight("`a${b", "ts"), "string"), ["`a"])
  assert.deepEqual(kinds('name: "Ah\nb: 1', "yaml"), [
    "key:name",
    "punct::",
    " ",
    'string:"Ah',
    "\n",
    "key:b",
    "punct::",
    " ",
    "number:1",
  ])
  assert.deepEqual(kinds('{"a', "json"), ["punct:{", 'string:"a'])
})

it("diff: headers until the first hunk, then a line is what its first character says", () => {
  assert.deepEqual(
    highlight(
      "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same\n--- a removed rule\n\\ No newline",
      "diff",
    ).map((t) => t.kind),
    [
      "meta",
      "plain",
      "meta",
      "plain",
      "meta",
      "plain",
      "meta",
      "plain",
      "del",
      "plain",
      "add",
      "plain",
      "del",
      "plain",
      "comment",
    ],
  )
})

it("a programming language's text past the library's limit stays plain", () => {
  const long = "const a = 1\n".repeat(2_000)
  assert.deepEqual(highlight(long, "ts"), [{ kind: "plain", text: long }])
  assert.ok(highlight("k: 1\n".repeat(10_000), "yaml").length > 1)
})

it("a language outside the families is plain text, and a language is named in any case", () => {
  assert.deepEqual(highlight("a = 1", "brainfuck"), [{ kind: "plain", text: "a = 1" }])
  assert.deepEqual(highlight("a = 1", undefined), [{ kind: "plain", text: "a = 1" }])
  assert.deepEqual(highlight("", "ts"), [])
  assert.deepEqual(highlight("const", "TS"), [{ kind: "keyword", text: "const" }])
})
