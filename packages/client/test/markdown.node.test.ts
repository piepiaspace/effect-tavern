// The Markdown subset the reader draws: blocks cut as the paragraphs were, CJK punctuation beside a mark, the
// block in flight mended, indented lines kept as prose, HTML and images as text, and the previews' plain text.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly"
import { gfm } from "micromark-extension-gfm"
import {
  blocks,
  blocksCacheStats,
  excerpt,
  isPlainProse,
  mend,
  parse,
  parseLive,
  parsePrepared,
  prepareLive,
  plain,
  trimPending,
} from "../src/markdown.ts"

const types = (block: string, open = false) => parse(open ? mend(block) : block).map((n) => n.type)
const inlines = (block: string, open = false) => {
  const [p] = parse(open ? mend(block) : block)
  assert.equal(p?.type, "paragraph")
  return (p as { children: { type: string; value?: string }[] }).children.map(
    (c) => c.type + (c.value ? `:${c.value}` : ""),
  )
}

test("blocks: the reader's paragraphs (blank lines), a fence keeps its blank lines, a run of blank lines is one cut", () => {
  assert.deepEqual(blocks("一\n\n二\n\n\n三\n"), ["一", "二", "三"])
  assert.deepEqual(blocks("一\n二"), ["一", "二"]) // one newline in prose is a paragraph too: no second density
  assert.deepEqual(blocks("一\n二\n\n三\n四"), ["一", "二", "三", "四"])
  assert.deepEqual(blocks("一  \n二"), ["一  \n二"]) // a hard break stays the tight line
  assert.deepEqual(blocks("一\\\n二"), ["一\\\n二"])
  assert.deepEqual(blocks("- 一\n- 二"), ["- 一\n- 二"]) // not prose: a list, a table, a quote keep their lines
  assert.deepEqual(blocks("| a |\n| - |\n| b |"), ["| a |\n| - |\n| b |"])
  assert.deepEqual(blocks("> 一\n> 二"), ["> 一\n> 二"])
  assert.deepEqual(blocks("前\n\n```\na\n\nb\n```\n\n后"), ["前", "```\na\n\nb\n```", "后"])
  assert.deepEqual(blocks("~~~~\n```\n\nx\n~~~\n~~~~\n\n后"), ["~~~~\n```\n\nx\n~~~\n~~~~", "后"]) // closes only at its own run
  assert.deepEqual(blocks("```\n未闭合\n\n仍在栅栏内"), ["```\n未闭合\n\n仍在栅栏内"])
  assert.deepEqual(blocks("```foo```\n\n后"), ["```foo```", "后"]) // inline code, not a fence (no backtick in an info string)
  assert.deepEqual(blocks("~~~ a~b\nx\n~~~\n\n后"), ["~~~ a~b\nx\n~~~", "后"]) // a tilde fence's info string may hold anything
  assert.deepEqual(blocks("一\r\n\r\n二"), ["一", "二"])
  assert.deepEqual(blocks(""), [])
  assert.deepEqual(blocks("   \n\n  "), [])
})

test("the two voices beside CJK punctuation: CommonMark alone makes none of these strong", () => {
  // the two voices beside CJK punctuation: CommonMark alone makes none of these strong (the closing ** is not
  // right-flanking after a full-width quote or ？ when a CJK character follows)
  assert.deepEqual(inlines("**“您是……新来的牧师先生，对吧？”**她问"), ["strong", "text:她问"])
  assert.deepEqual(inlines("**他说“别动。”**然后转身"), ["strong", "text:然后转身"])
  assert.deepEqual(inlines("*嗓音比水更软。*她望向你"), ["emphasis", "text:她望向你"])
  assert.deepEqual(inlines("她笑了**一下**，小小地"), ["text:她笑了", "strong", "text:，小小地"])
  assert.deepEqual(inlines("***粗斜***体"), ["emphasis", "text:体"]) // emphasis holding strong, as CommonMark nests them
  assert.deepEqual(inlines("~~划掉~~的"), ["delete", "text:的"])
  assert.deepEqual(inlines("20~25度之间"), ["text:20~25度之间"]) // one tilde is never strikethrough
})

test("the block in flight: an unclosed mark is closed for display, the text itself untouched", () => {
  // the block in flight: an unclosed mark is closed for display, the text itself untouched; a closed block mends to
  // the same string, so the memo over it holds when the block stops being the last one
  assert.equal(mend("**她坐在木椅**靠背"), "**她坐在木椅**靠背")
  assert.equal(mend("她说：“别"), "她说：“别")
  assert.deepEqual(inlines("**她坐在木椅", true), ["strong"])
  assert.deepEqual(inlines("*你还未来得及辨清", true), ["emphasis"])
  assert.deepEqual(inlines("**她坐在木椅"), ["text:**她坐在木椅"]) // landed as the model left it
  assert.deepEqual(inlines("她说：“别", true), ["text:她说：“别"]) // a quote is not a mark
  assert.deepEqual(types("```js\nlet a = 1", true), ["code"]) // a fence open at the end is a code block already
})

test("indented lines are prose (SillyTavern shows an indented opening as a code block); full-width indents stay", () => {
  assert.deepEqual(inlines("    缩进的开场白"), ["text:缩进的开场白"])
  assert.deepEqual(inlines("\t缩进的开场白"), ["text:缩进的开场白"])
  assert.deepEqual(inlines("　　全角缩进"), ["text:　　全角缩进"])
  assert.deepEqual(types("```\n  code\n```"), ["code"])
})

test("the rest of the subset", () => {
  assert.deepEqual(types("# 标题"), ["heading"])
  assert.deepEqual(types("> 引用"), ["blockquote"])
  assert.deepEqual(types("- a\n- b"), ["list"])
  assert.deepEqual(types("---"), ["thematicBreak"])
  assert.deepEqual(types("| a | b |\n|---|:-:|\n| 1 | 2 |"), ["table"])
  const table = parse("| a | b |\n|---|:-:|\n| 1 | 2 |")[0] as { align: (string | null)[]; children: unknown[] }
  assert.deepEqual([table.align, table.children.length], [[null, "center"], 2])
})

test("raw HTML is text (an html node, drawn as its source), an image is its alt", () => {
  assert.deepEqual(inlines("<b>粗</b>"), ["html:<b>", "text:粗", "html:</b>"])
  assert.deepEqual(types("<div>\n块\n</div>"), ["html"])
  assert.deepEqual(inlines("![一张图](http://x/i.png)"), ["image"])
})

test("plain: the marks off, for a one-line preview; blocks, items and cells joined by a space", () => {
  assert.equal(plain("**“您是……对吧？”**\n\n*嗓音比水更软*"), "“您是……对吧？” 嗓音比水更软")
  assert.equal(
    plain("# 标题\n\n- a\n- b\n\n---\n\n`c` ~~d~~ [链接](https://x.y) ![图](http://i)"),
    "标题 a b c d 链接 图",
  )
  assert.equal(plain("| a | b |\n|---|---|\n| 1 | 2 |"), "a b 1 2")
  assert.equal(plain(""), "")
})

test("fast path matches mdast-util-from-markdown + gfm + cjk-friendly exactly", () => {
  const refOptions = {
    extensions: [gfm(), cjkFriendlyExtension(), { disable: { null: ["codeIndented"] } }],
    mdastExtensions: [gfmFromMarkdown()],
  }
  const shape = (ns: readonly unknown[]): unknown =>
    ns.map((n) => {
      const node = n as { type: string; value?: string; children?: readonly unknown[] }
      return {
        type: node.type,
        ...(node.value !== undefined ? { value: node.value } : {}),
        ...(node.children ? { children: shape(node.children) } : {}),
      }
    })
  const cases = [
    "普通中文段落，没有星号。",
    "    缩进的普通段落   ",
    "　　全角缩进保留",
    "**“您是……新来的牧师先生，对吧？”**她问",
    "*“昨夜三更有人来过，”*掌柜",
    "她笑了**一下**，小小地，又*轻声*补充。",
    "a*b*c and **bold** text",
    'foo*"bar"*baz',
    'foo**"bar"**baz',
    '"**bold**" and (*italic*)',
    "2 * 3 * 4",
    "* 列表项",
    "- 列表项",
    "***",
    "* * *",
    "---",
    "***粗斜***体",
    "**嵌套 *斜体* 测试**",
    "**未闭合的粗体",
    "*未闭合的斜体",
    "**a***b*",
    "*a**b*",
    "She says, **“Three miles east.”**",
    "marked *overdue*.",
    "hello *world*!",
    "1. 有序列表",
    "2026年，天气晴。",
  ]
  for (const s of cases) {
    assert.deepEqual(shape(parse(s)), shape(fromMarkdown(s, refOptions).children), `mismatch: ${s}`)
  }
})

test("mend: fences, inline code, emphasis/strikethrough, CJK boundaries, and non-openers", () => {
  // Fenced code blocks
  assert.equal(mend("```js\nlet a = 1"), "```js\nlet a = 1\n```")
  assert.equal(mend("```js\nlet a = 1\n```"), "```js\nlet a = 1\n```")
  assert.equal(mend("~~~py\nx = 1"), "~~~py\nx = 1\n~~~")
  assert.equal(mend("````md\n```\ncode"), "````md\n```\ncode\n````")
  assert.equal(mend("```js\n**not bold"), "```js\n**not bold\n```") // inline marks inside open fence untouched

  // Inline code spans
  assert.equal(mend("`code"), "`code`")
  assert.equal(mend("``code ` here"), "``code ` here``")
  assert.equal(mend("``code`"), "``code` ``")
  assert.equal(mend("`closed` and `open"), "`closed` and `open`")
  assert.equal(mend("foo `"), "foo `") // empty trailing backtick not turned into ``

  // Emphasis, strong, nested, and CJK boundaries
  assert.equal(mend("**“对吧？”"), "**“对吧？”**")
  assert.deepEqual(inlines("**“对吧？”", true), ["strong"])
  assert.equal(mend("**她坐在木椅 "), "**她坐在木椅** ")
  assert.deepEqual(inlines("**她坐在木椅 ", true), ["strong"])
  assert.equal(mend("***粗斜"), "***粗斜***")
  assert.equal(mend("***粗斜**"), "***粗斜***")
  assert.equal(mend("***粗斜*"), "***粗斜***")
  assert.equal(mend("**粗 *斜"), "**粗 *斜***")
  assert.equal(mend("**bold `code"), "**bold `code`**")
  assert.equal(mend("_italic"), "_italic_")
  assert.equal(mend("__bold"), "__bold__")
  assert.equal(mend("___both"), "___both___")

  // Strikethrough
  assert.equal(mend("~~删除"), "~~删除~~")
  assert.deepEqual(inlines("~~删除", true), ["delete"])
  assert.equal(mend("20~25度之间"), "20~25度之间")

  // Non-openers, list bullets, snake_case, escapes, thematic breaks
  assert.equal(mend("* "), "* ")
  assert.equal(mend("* 列表项"), "* 列表项")
  assert.equal(mend("- *斜体"), "- *斜体*")
  assert.equal(mend("foo_bar_baz"), "foo_bar_baz")
  assert.equal(mend("foo_bar"), "foo_bar")
  assert.equal(mend("\\*escaped"), "\\*escaped")
  assert.equal(mend("a * b"), "a * b")
  assert.equal(mend("***"), "***")
  assert.equal(mend("* * *"), "* * *")
  assert.equal(mend("___"), "___")
  assert.equal(mend("**"), "**")
  assert.equal(mend("*"), "*")
  assert.equal(mend("**a***b*"), "**a***b*")
  assert.equal(mend("*a**b*"), "*a**b*")
})

test("blocks: a cut is split exactly when the parser sees paragraphs alone, over every pair of lines and a triple around each", () => {
  // the splitter has no parser (the runtime counts paragraphs with it too), so the parser is its reference here
  const LINES = [
    "她推开门。",
    "    缩进的一行",
    "**她**说",
    "# 标题",
    "#不是标题",
    "> 引用",
    "- 列表",
    "-",
    "* 列表",
    "+ 列表",
    "1. 第一",
    "2. 第二",
    "1.",
    "1990. 那一年",
    "1234567890. 太长",
    "---",
    "- - -",
    "***",
    "===",
    "= =",
    "```js",
    "```a``` 行内",
    "~~~",
    "<div>",
    "</div>",
    "<b>粗</b>",
    "<b>",
    "</b>",
    "<!-- 注 -->",
    "[a]: http://x.y",
    "[a]: http://x.y 后文",
    "[^a]: 脚注",
    "[旁白]：她说",
    "[旁白]: 她说",
    "a | b",
    "- | -",
    "--- | --- | ---",
    "| a |",
    "| - |",
    "| a \\| b |",
  ]
  // the lines that open or close a block by themselves, or continue one, for the ends of a triple
  const ENDS = ["她推开门。", "    缩进的一行", "# 标题", "> 引用", "- 列表", "2. 第二", "---", "===", "```js", "<div>"]
  const wrong: string[] = []
  const check = (ls: string[]) => {
    const cut = ls.join("\n")
    const paragraphs = parse(cut).every((n) => n.type === "paragraph")
    // an open fence runs to the end either way, so it is one block whatever follows it
    if (blocks(cut).length > 1 !== paragraphs) wrong.push(cut)
  }
  for (const a of LINES)
    for (const b of LINES) {
      check([a, b])
    }
  for (const a of ENDS) for (const b of LINES) for (const c of [...ENDS, "- | -", "a | b"]) check([a, b, c])
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} cuts disagree`)
})

test("blocks: ambiguous cuts follow CommonMark/GFM", () => {
  assert.deepEqual(blocks("标题\n==="), ["标题\n==="])
  assert.deepEqual(blocks("<div>\n块\n</div>"), ["<div>\n块\n</div>"])
  assert.deepEqual(blocks("<b>一</b>\n<b>二</b>"), ["<b>一</b>", "<b>二</b>"])
  assert.deepEqual(blocks("a | b\nc | d"), ["a | b", "c | d"])
  assert.deepEqual(blocks("a | b\n- | -\n1 | 2"), ["a | b\n- | -\n1 | 2"])
  // CommonMark only allows `1.` to interrupt a paragraph, not `2.`
  assert.deepEqual(blocks("第一行\n2. 第二行"), ["第一行", "2. 第二行"])
  assert.deepEqual(blocks("第一行\n1. 第二行"), ["第一行\n1. 第二行"])
  // With `codeIndented` disabled, `    > 第一行\n续行` parses as a blockquote
  assert.deepEqual(blocks("    > 第一行\n续行"), ["    > 第一行\n续行"])
  assert.deepEqual(blocks("第一行\n___"), ["第一行\n___"])
})

test("mend: preserves Markdown links, autolinks, streaming URLs, and emoji surrogate boundaries", () => {
  assert.deepEqual(parse(mend("[链接](https://host.test/foo*bar)")), parse("[链接](https://host.test/foo*bar)"))
  assert.deepEqual(parse(mend("[链接](https://host.test/foo_bar_baz)")), parse("[链接](https://host.test/foo_bar_baz)"))
  assert.deepEqual(
    parse(mend('[链接](https://en.wikipedia.org/wiki/Foo_(bar)*baz "title *here*")')),
    parse('[链接](https://en.wikipedia.org/wiki/Foo_(bar)*baz "title *here*")'),
  )
  assert.deepEqual(parse(mend("[链接](<https://host.test/foo *bar>)")), parse("[链接](<https://host.test/foo *bar>)"))
  assert.deepEqual(parse(mend("<https://host.test/foo*bar>")), parse("<https://host.test/foo*bar>"))
  assert.equal(mend("[链接](https://host.test/foo*bar"), "[链接](https://host.test/foo*bar")
  assert.equal(mend("<https://host.test/foo*bar"), "<https://host.test/foo*bar")
  assert.deepEqual(parse(mend("__你好__🙂")), parse("__你好__🙂"))
  assert.deepEqual(parse(mend("**你好**🙂")), parse("**你好**🙂"))
  assert.deepEqual(parse(mend("🙂__你好__🙂")), parse("🙂__你好__🙂"))
  assert.equal(mend("__你好__🙂"), "__你好__🙂")
})

test("excerpt: single-pass plain-text prefix strips marks and stops at max chars", () => {
  assert.equal(excerpt("**“您是……对吧？”**\n\n*嗓音比水更软*"), "“您是……对吧？” 嗓音比水更软")
  assert.equal(
    excerpt("# 标题\n\n- 第一条\n- 第二条\n\n---\n\n`code` ~~删掉~~ [链接](https://x.y) ![图](http://i)"),
    "标题 第一条 第二条 code 删掉 链接 图",
  )
  assert.equal(excerpt("一二三四五六七八九十".repeat(20), 12), "一二三四五六七八九十一二")
  assert.equal(excerpt(""), "")
  // Bracketed label without `](url)` on the same line must not swallow prose until a later link
  assert.equal(excerpt("[状态栏]\n中间正文。\n[查看](https://example.com)"), "[状态栏] 中间正文。 查看")
  assert.equal(excerpt("[词条](https://en.wikipedia.org/wiki/Foo_(bar)) 后续文字"), "词条 后续文字")
})

test("markdown regressions: bare GFM URLs, CJK underscore, parseSimpleStars parity, and bracketed prose lines", () => {
  assert.equal(
    mend("Visit https://en.wikipedia.org/wiki/Foo_(bar)_baz"),
    "Visit https://en.wikipedia.org/wiki/Foo_(bar)_baz",
  )
  assert.equal(mend("__“对吧？”__她"), "__“对吧？”__她")
  assert.deepEqual(inlines("She said*—wait—*no"), ["text:She said*—wait—*no"])
  assert.deepEqual(inlines("a**“quote”**b"), ["text:a**“quote”**b"])
  assert.deepEqual(blocks("[地点：酒馆]\n雨下得很大。\n灯火昏黄。"), ["[地点：酒馆]", "雨下得很大。", "灯火昏黄。"])
  assert.deepEqual(blocks("[ref]: https://example.com\n第二行"), ["[ref]: https://example.com\n第二行"])
})

test("blocks: bounded cache preserves streaming prefix reuse across interleaved unrelated calls", () => {
  const base = "第一段正文，安静地落下。\n\n第二段正文，风声渐紧。\n\n第三段："
  assert.deepEqual(blocks(base), ["第一段正文，安静地落下。", "第二段正文，风声渐紧。", "第三段："])

  const before = blocksCacheStats().prefixHits
  let streaming = base
  for (let i = 1; i <= 4; i++) {
    // Interleave unrelated blocks() / plain() calls (simulating ThinkRow, previews, editors).
    assert.equal(plain(`思考片段 ${i}\n\n**加粗**`), `思考片段 ${i} 加粗`)
    assert.deepEqual(blocks(`旁白 ${i}\n\n补充 ${i}`), [`旁白 ${i}`, `补充 ${i}`])
    streaming += `字${i}`
    assert.deepEqual(blocks(streaming), [
      "第一段正文，安静地落下。",
      "第二段正文，风声渐紧。",
      `第三段：${"字1字2字3字4".slice(0, i * 2)}`,
    ])
  }
  assert.equal(
    blocksCacheStats().prefixHits - before,
    4,
    "streaming turn must reuse its cached prefix on every delta despite interleaved calls",
  )
})

test("isPlainProse: fast-path guard accepts plain prose and rejects all markdown/GFM/hole syntax", () => {
  assert.equal(isPlainProse("普通中文段落，没有星号。"), true)
  assert.equal(isPlainProse("　　全角缩进与英文 foo-bar，2026年。"), true)
  assert.equal(isPlainProse(""), true)
  for (const rich of [
    "**粗体**",
    "*斜体*",
    "_下划线_",
    "`code`",
    "~~删除~~",
    "[链接](https://x.y)",
    "<b>html</b>",
    "# 标题",
    "> 引用",
    "- 列表",
    "1. 有序",
    "a | b",
    "第一行\n第二行",
    "hello {{char}}",
    "visit https://example.com",
    "www.example.com",
    "a@b.com",
    "a &amp; b",
    "a\\*b",
  ]) {
    assert.equal(isPlainProse(rich), false, `must reject rich syntax: ${rich}`)
  }
})

test("fast paths (inline code/del, fences, incremental tables & lists) match fromMarkdown exactly", () => {
  const refOptions = {
    extensions: [gfm(), cjkFriendlyExtension(), { disable: { null: ["codeIndented"] } }],
    mdastExtensions: [gfmFromMarkdown()],
  }
  const shape = (ns: readonly unknown[]): unknown =>
    ns.map((n) => {
      const node = n as Record<string, unknown>
      const out: Record<string, unknown> = { type: node.type }
      if (node.value !== undefined) out.value = node.value
      if (node.lang !== undefined) out.lang = node.lang
      if (node.meta !== undefined) out.meta = node.meta
      if (node.ordered !== undefined) out.ordered = node.ordered
      if (node.start !== undefined) out.start = node.start
      if (node.spread !== undefined) out.spread = node.spread
      if (node.checked !== undefined) out.checked = node.checked
      if (node.align !== undefined) out.align = node.align
      if (Array.isArray(node.children)) out.children = shape(node.children)
      return out
    })

  const cases = [
    // Inline code + strikethrough + bold/em
    "调用 `renderBlock(1)` 时，检查 **缓存** 并清理 ~~旧状态~~ 和 *提示*。",
    "保留 ` a ` 边缘空格差异和 ``nested ` tick`` 场景",
    "温度在 20~25度，不要误判 ~单波浪~ 为删除线",
    "~~~三波浪~~~ 与 `未闭合",
    // Fenced code blocks
    '```ts title="demo"\nconst x = 1\nconsole.log(x)\n```',
    "   ```js\n   indented()\n     deeper()\n   ```",
    "~~~py\nx = 1\n~~~",
    "```ts\nunclosed()\n",
    "```ts\ncode\n```\ntrailing paragraph",
    // Tables (with alignment, escaped pipes, inline code/bold, post-table thematic breaks)
    "| ID | 名称 | 状态 |\n| ---: | --- | :---: |\n| 1 | **节点** | `ok` |\n| 2 | a\\|b | ~~off~~ |",
    "| a | b |\n| - | - |\n| `x|y` | z |",
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n---",
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n***",
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n___",
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n   ---",
    // Flat & complex lists
    "- **条目 1**：`a` 与 ~~b~~\n- **条目 2**：*c*\n-",
    "1. 第一项\n2. 第二项\n3. 第三项",
    "- 父项\n  - 子项",
    "- [x] 已完成\n- [ ] 待办",
  ]
  for (const s of cases) {
    assert.deepEqual(shape(parse(s)), shape(fromMarkdown(s, refOptions).children), `AST mismatch for:\n${s}`)
  }

  // Incremental identity preservation for streaming tables and lists
  const t1 = parse("| A | B |\n| --- | --- |\n| 1 | x |\n| 2 | y")[0] as { children: unknown[] }
  const t2 = parse("| A | B |\n| --- | --- |\n| 1 | x |\n| 2 | yz")[0] as { children: unknown[] }
  assert.equal(t1.children[0], t2.children[0], "streaming table must reuse header row reference")
  assert.equal(t1.children[1], t2.children[1], "streaming table must reuse stable body row reference")
  assert.notEqual(t1.children[2], t2.children[2], "streaming table must update modified last row")

  const l1 = parse("- 第一项\n- 第二项\n- 第三")[0] as { children: unknown[] }
  const l2 = parse("- 第一项\n- 第二项\n- 第三项")[0] as { children: unknown[] }
  assert.equal(l1.children[0], l2.children[0], "streaming list must reuse stable first item reference")
  assert.equal(l1.children[1], l2.children[1], "streaming list must reuse stable second item reference")
  assert.notEqual(l1.children[2], l2.children[2], "streaming list must update modified last item")
})

test("trimPending / prepareLive / parseLive: holds back undecided trailing syntax and promotes streaming table headers", () => {
  // Trailing lone block-level prefixes are held back
  assert.equal(trimPending("- "), "")
  assert.equal(trimPending("1."), "")
  assert.equal(trimPending("```ts"), "")
  assert.equal(trimPending("- 第一项\n- "), "- 第一项")
  assert.equal(trimPending("- 第一项\n-"), "- 第一项")

  // Dangling inline openers held back; closed delimiters preserved
  assert.equal(trimPending("她说**"), "她说")
  assert.equal(trimPending("她说~~"), "她说")
  assert.equal(trimPending("她说["), "她说")
  assert.equal(trimPending("她说</"), "她说")
  assert.equal(trimPending("**粗体**"), "**粗体**")
  assert.equal(prepareLive("她说**你"), "她说**你**")

  // Partial closing fence prefix held back inside open code block
  assert.equal(trimPending("```ts\nconst a = 1\n``"), "```ts\nconst a = 1")
  assert.equal(trimPending("```ts\nconst a = 1"), "```ts\nconst a = 1")

  // Streaming table header promotion before delimiter row arrives
  const promoted = parseLive("| 角色 | 好感 | 状态 |")
  assert.equal(promoted.length, 1)
  assert.equal(promoted[0]?.type, "table")
  assert.equal((promoted[0] as { children: unknown[] }).children.length, 1)
})

test("trimPending / prepareLive: pending line marks keep valid prefixes and let adversarial lines through", () => {
  // Valid pending line prefixes are still held back
  for (const pending of [
    ">",
    "###",
    "- -",
    "1",
    "42",
    "123",
    "1.",
    "123456789.",
    "1)",
    "> 1. ",
    "- 1.",
    "- **",
    "*",
    "+",
    "|",
  ]) {
    assert.equal(trimPending(pending), "", `expected pending line to be trimmed: ${JSON.stringify(pending)}`)
  }

  // Whitespace-only lines, lines that only begin with a number, numeric table rows, and 10+ digit runs pass through
  for (const pass of [
    "   \t ",
    "2025-01-01",
    "100 - 50",
    "1234567890",
    "1234567890.",
    "1..",
    "| 1 | 2 |",
    "| 100 | 200 | 300 |",
    "| -5 | +10 |",
  ]) {
    assert.equal(trimPending(pass), pass, `expected line to pass through unchanged: ${JSON.stringify(pass)}`)
  }

  // Inputs that made the old pattern backtrack exponentially are not held back
  for (const input of [
    "- ".repeat(25) + "a",
    "> " + "1".repeat(24) + "a",
    "- ".repeat(200) + "a",
    "| A | B |\n" + "| :--- ".repeat(200) + "a",
  ]) {
    assert.equal(trimPending(input), input)
    assert.equal(prepareLive(input), input)
  }
})

test("parseLive: a list marker never shows as text or joins the item above while it streams", () => {
  type Shown = { type: string; value?: string; children?: readonly Shown[] }
  const text = (n: Shown): string => n.value ?? n.children?.map(text).join("") ?? ""
  const shown = (doc: string) => {
    const out: string[] = []
    for (let i = 1; i <= doc.length; i++) {
      const nodes = parseLive(doc.slice(0, i))
      const now = nodes.map((n) => `${n.type}:${text(n)}`).join("|")
      if (now !== (out.at(-1) ?? "")) out.push(now)
    }
    return out
  }
  assert.deepEqual(shown("1. 甲\n2. 乙"), ["list:甲", "list:甲乙"])
  assert.deepEqual(shown("- 1. 甲"), ["list:甲"])
  assert.deepEqual(shown("> 1. 甲\n> 2. 乙"), ["blockquote:甲", "blockquote:甲乙"])
  assert.deepEqual(shown("- **甲**"), ["list:甲"])
})

test("parseLive / parsePrepared / parse: open-table promotion stability, aligned delimiters, numeric rows, and post-table thematic breaks", () => {
  // Header stays promoted across trailing newline and partial aligned delimiters
  for (const open of [
    "| A | B |",
    "| A | B |\n",
    "| A | B |\r\n",
    "| A | B |\n|",
    "| A | B |\n| :---",
    "| A | B |\n| :---: |",
    "| A | B |\n| ---: |",
    "| A | B |\n| :--- | :",
  ]) {
    const nodes = parseLive(open)
    assert.equal(nodes.length, 1, `expected single node for ${JSON.stringify(open)}`)
    assert.equal(nodes[0]?.type, "table", `expected table node for ${JSON.stringify(open)}`)
    assert.equal((nodes[0] as { children: unknown[] }).children.length, 1)
  }

  // promoteOpenTable also preserves promotion directly when prepared retains a trailing newline or partial delimiter
  for (const prepared of ["| A | B |\n", "| A | B |\n| :---", "| A | B |\n| :---: |", "| A | B |\n| ---: |"]) {
    const nodes = parsePrepared(prepared, true)
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0]?.type, "table")
    assert.equal((nodes[0] as { children: unknown[] }).children.length, 1)
  }

  // Complete aligned delimiter transitions cleanly to aligned table and numeric body rows render immediately
  const withRow = parseLive("| A | B |\n| --- | --- |\n| 1 | 2 |")
  assert.equal(withRow.length, 1)
  assert.equal(withRow[0]?.type, "table")
  assert.equal((withRow[0] as { children: unknown[] }).children.length, 2)

  const aligned = parseLive("| A | B |\n| :--- | ---: |\n| -5 | +10 |")
  assert.equal(aligned.length, 1)
  assert.equal(aligned[0]?.type, "table")
  assert.deepEqual((aligned[0] as { align: unknown[] }).align, ["left", "right"])
  assert.equal((aligned[0] as { children: unknown[] }).children.length, 2)

  // Non-delimiter second line falls back to normal paragraph parsing
  assert.deepEqual(types("| A | B |\nplain line"), ["paragraph"])
  assert.deepEqual(
    parseLive("| A | B |\nplain line").map((n) => n.type),
    ["paragraph"],
  )

  // Post-table thematic breaks close the table and emit a thematicBreak
  for (const sep of ["---", "***", "___", "   ---"]) {
    assert.deepEqual(types(`| A | B |\n| --- | --- |\n| 1 | 2 |\n${sep}`), ["table", "thematicBreak"])
  }
})
