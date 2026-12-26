// The measurements themselves, the same in Bun, Chrome and WKWebView: each row times what the app runs today against
// the kernel doing the same job from the same JS strings, bridge included. `main.ts` runs it here, `page.ts` in a page.
import * as docsTools from "../../../packages/runtime/src/catalog/docs.ts"
import { blocks, mend, parse } from "../../../packages/client/src/markdown.ts"
import { highlight } from "../../../packages/client/src/highlight.ts"
import { fold, pieces } from "../../../packages/client/src/stories.ts"
import { corpus, random } from "./corpus.ts"
import * as docsWithCjk from "./docs-cjk.ts"
import { Prose, Search } from "./kernel.ts"

type DocPage = docsTools.DocPage
/** The manual's index and ranking, private to docs.ts: `main.ts` loads that file with these two exported. */
interface Manual {
  readonly indexOf: (pages: readonly DocPage[]) => { readonly entries: readonly unknown[] }
  readonly rank: (index: unknown, query: string) => { readonly entry: { readonly id: string } }[]
}
const { indexOf, rank } = docsTools as unknown as Manual
const cjk = docsWithCjk as unknown as Manual

export interface Input {
  readonly search: Uint8Array
  readonly prose: Uint8Array
  readonly pages: readonly DocPage[]
  readonly code: string
}
export interface Row {
  readonly name: string
  readonly ts: number
  readonly wasm: number
}
export interface Report {
  readonly rows: Row[]
  readonly startup: { search: number; prose: number }
  readonly memory: { search: number; searchCorpus: number; prose: number }
  readonly facts: string[]
}

let sink = 0
/** Median microseconds of one call, over samples long enough for a clock that ticks once a millisecond (WebKit's). */
const time = (f: () => number, sampleMs = 24, samples = 11): number => {
  let n = 1
  for (;;) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink ^= f()
    if (performance.now() - t >= sampleMs) break
    n *= 2
  }
  const out: number[] = []
  for (let s = 0; s < samples; s++) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink ^= f()
    out.push(((performance.now() - t) * 1000) / n)
  }
  return out.sort((a, b) => a - b)[samples >> 1]
}
const same = (what: string, a: unknown, b: unknown) => {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)]
  if (x !== y) throw new Error(`${what}: the two sides differ\n  ts   ${x.slice(0, 300)}\n  wasm ${y.slice(0, 300)}`)
}

/** Every hit of `words` in `docs` as `[doc, start, end]`, by the function the shelf and the story list mark with. */
const marks = (docs: readonly string[], words: readonly string[]): number[] => {
  const out: number[] = []
  docs.forEach((d, i) => {
    let at = 0
    for (const p of pieces(d, words)) {
      if (p.hit) out.push(i, at, at + p.text.length)
      at += p.text.length
    }
  })
  return out
}
const spans = (rows: Uint32Array): number[] => {
  const out: number[] = []
  for (let i = 0; i < rows.length; i += 4) out.push(rows[i], rows[i + 2], rows[i + 3])
  return out
}

export const run = async (input: Input): Promise<Report> => {
  const compile = async (bytes: Uint8Array) => {
    const t = performance.now()
    let n = 0
    let module!: WebAssembly.Module
    do {
      module = await WebAssembly.compile(bytes)
      new WebAssembly.Instance(module, {})
      n++
    } while (performance.now() - t < 100)
    return { module, ms: (performance.now() - t) / n }
  }
  const [s, p] = [await compile(input.search), await compile(input.prose)]
  const text = corpus(input.code)
  const facts: string[] = []
  const rows: Row[] = []
  const row = (name: string, ts: () => number, wasm: () => number) =>
    rows.push({ name, ts: time(ts), wasm: time(wasm) })

  // ── P1 ──
  const search = new Search(s.module)
  const fresh = search.bytes

  // spans agree on text made to break an offset: emoji, lone surrogates, CJK beside ASCII, needles over both
  const next = random(7)
  const bits = ["雾", "渡口", "👩‍🚀", "\ud83d", "\udc00", "Ferry", "ferry", "é", "İ", " ", "\n", "“", "x", "口"]
  for (let i = 0; i < 400; i++) {
    const docs = Array.from({ length: 5 }, () =>
      Array.from({ length: Math.floor(next() * 40) }, () => bits[Math.floor(next() * bits.length)]).join(""),
    )
    search.load(docs)
    for (const words of [["ferry"], ["渡口", "x"], ["口", "ferry", "雾渡"]])
      same(`literals ${JSON.stringify([docs, words])}`, marks(docs, words), spans(search.literals(words)))
  }
  facts.push("literal spans equal pieces() on 1200 generated cases (emoji, lone surrogates, CJK)")

  const shelf = text.cards.map((c) => `${c.title}\n${c.summary}`)
  search.load(shelf)
  const words = ["渡口", "lantern"]
  const admitted = () => {
    let n = 0
    for (const c of text.cards) {
      const f = [c.title, c.summary].map(fold)
      if (words.every((w) => f.some((x) => x.includes(w)))) n++
    }
    return n
  }
  row("shelf: 500 cards, two words (filter / fuzzy rank)", admitted, () => search.fuzzy(words.join(" ")).length)
  row(
    "shelf: mark two words in 500 cards",
    () => marks(shelf, words).length,
    () => search.literals(words).length,
  )
  facts.push(`shelf keeps ${admitted()} cards by substring, ${search.fuzzy(words.join(" ")).length / 4} by fuzzy`)

  search.load([text.log])
  row(
    `find one word in a ${Math.round(text.log.length / 1024)} KB tool output`,
    () => marks([text.log], ["error"]).length,
    () => search.literals(["error"]).length,
  )
  const many = ["error", "reset", "timeout", "refused", "denied", "panic", "fatal", "abort"]
  same("log hits", marks([text.log], many), spans(search.literals(many)))
  row(
    "find eight words in the same output",
    () => marks([text.log], many).length,
    () => search.literals(many).length,
  )
  row(
    "the same, a text seen for the first time (load + find)",
    () => marks([text.log], many).length,
    () => (search.load([text.log]), search.literals(many).length),
  )
  const chars = text.turns.reduce((n, t) => n + t.length, 0)
  search.load(text.turns)
  row(
    `find one word in 1000 turns (${Math.round(chars / 1024)}K chars)`,
    () => marks(text.turns, ["白山茶"]).length,
    () => search.literals(["白山茶"]).length,
  )
  const searchCorpus = search.bytes

  const manual = new Search(s.module)
  const sections = input.pages.flatMap((page) =>
    page.sections.map((x) => ({
      id: x.anchor ? `${page.id}#${x.anchor}` : page.id,
      text: `${page.title}\n${x.heading}\n${x.heading}\n${x.text}`,
    })),
  )
  const docs = sections.map((x) => x.text)
  manual.load(docs, true)
  const index = indexOf(input.pages)
  const indexCjk = cjk.indexOf(input.pages)
  const top = (q: string) =>
    rank(index, q)
      .slice(0, 8)
      .map((h) => h.entry.id)
  const topWasm = (q: string) => {
    const r = manual.rank(q)
    return Array.from({ length: Math.min(8, r.length / 2) }, (_, i) => sections[r[i * 2]].id)
  }
  const queries = ["prompt cache prefix", "code.run host.world", "how do approval flows work", "stateSchema migrations"]
  let agree = 0
  for (const q of queries) if (JSON.stringify(top(q)) === JSON.stringify(topWasm(q))) agree++
  facts.push(`manual: the first eight sections agree on ${agree} of ${queries.length} English queries`)
  for (const q of ["提示词缓存", "审批流程", "世界书"])
    facts.push(
      `manual: ${q} → today ${rank(index, q).length} sections, wasm with CJK terms ${manual.rank(q).length / 2}, docs.ts with CJK terms ${cjk.rank(indexCjk, q).length}`,
    )
  row(
    `manual: build the index over ${docs.length} sections`,
    () => indexOf(input.pages).entries.length,
    () => (manual.load(docs, true), 1),
  )
  row(
    "manual: the same with CJK terms in docs.ts too",
    () => cjk.indexOf(input.pages).entries.length,
    () => (manual.load(docs, true), 1),
  )
  row(
    "manual: rank one query",
    () => rank(index, queries[0]).length,
    () => manual.rank(queries[0]).length,
  )

  // ── P2: upstream as it stands, without the reader's dialect: a lower bound on both size and time ──
  const prose = new Prose(p.module)
  const said = "**“对吧？”**她"
  const strong = (t: Uint32Array) => t.some((k, i) => i % 3 === 0 && k === 36)
  facts.push(
    `upstream bold in ${said}: ${strong(prose.markdown(said))}; ours: ${JSON.stringify(parse(said)).includes("strong")}`,
  )
  let salt = 0
  row(
    `markdown: a ${Math.round(text.prose.length / 1024)}K-char reply, whole`,
    // a new first line each time, or `blocks` answers from its cache
    () => blocks(`${salt++}\n\n${text.prose}`).reduce((n, b) => n + parse(b).length, 0),
    () => prose.markdown(`${salt++}\n\n${text.prose}`).length,
  )
  const tail = blocks(text.prose).find((b) => b.includes("**") && b.length > 80) ?? ""
  let cut = 1
  const written = () => tail.slice(0, (cut = (cut % tail.length) + 1))
  row(
    "markdown: one streamed frame (the block being written)",
    () => parse(mend(written())).length,
    () => prose.markdown(mend(written())).length,
  )
  for (const size of [2048, 20480]) {
    const code = text.code.slice(0, size)
    const lines = code.split("\n")
    const last = `${lines[lines.length - 2]}\n`
    row(
      `highlight: ${size / 1024} KB of TypeScript, whole`,
      () => highlight(code, "ts").length,
      () => {
        const l = prose.lexer("ts")
        const n = l.feed(code).length
        l.free()
        return n
      },
    )
    const held = prose.lexer("ts")
    held.feed(code)
    row(
      `highlight: the next line after ${size / 1024} KB (all again / one line)`,
      () => highlight(code + last, "ts").length,
      () => held.feed(last).length,
    )
    held.free()
  }
  if (sink === 0.5) facts.push("")
  return {
    rows,
    startup: { search: s.ms, prose: p.ms },
    memory: { search: fresh, searchCorpus, prose: prose.bytes },
    facts,
  }
}

export const print = (engine: string, r: Report): string =>
  [
    `### ${engine}`,
    "",
    "| job | today (µs) | wasm (µs) | today / wasm |",
    "| --- | ---: | ---: | ---: |",
    ...r.rows.map((x) => `| ${x.name} | ${x.ts.toFixed(1)} | ${x.wasm.toFixed(1)} | ${(x.ts / x.wasm).toFixed(2)}× |`),
    "",
    `compile + instantiate: search ${r.startup.search.toFixed(1)} ms, prose ${r.startup.prose.toFixed(1)} ms`,
    `linear memory: search ${r.memory.search / 1048576} MB empty, ${r.memory.searchCorpus / 1048576} MB after the corpora; prose ${r.memory.prose / 1048576} MB`,
    ...r.facts.map((f) => `- ${f}`),
  ].join("\n")
