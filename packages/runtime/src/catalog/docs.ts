// Load the manual on demand. Build the BM25 section index only on first search.
import { Effect, Schema } from "effect"
import { foldAscii, snippetAt } from "../context-engine/evidence.ts"
import { Rejected } from "../rejected.ts"
import { defineOp, type OpContext } from "./op.ts"

export interface DocSection {
  readonly anchor: string
  readonly heading: string
  readonly text: string
}
export interface DocPage {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly sections: readonly DocSection[]
}

const fold = (word: string) => {
  const w = word.toLowerCase()
  // a plural's s, so `cards` finds `card`
  return /^[a-z]{3,}s$/.test(w) && !w.endsWith("ss") ? w.slice(0, -1) : w
}

// ー is written between kana but belongs to no script of its own.
const TERM =
  /[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+/gu
/** Of a term `tokens` gave: whether it is of the CJK kind (its characters are all past ASCII). */
const isCjk = (term: string) => term.charCodeAt(0) > 127

/** Keep complete identifiers for precise matches and their parts for natural-language queries. A run of Chinese,
 *  Japanese or Korean has no spaces to cut at: it is its characters and its pairs of neighbours. */
export const tokens = (text: string): string[] => {
  const out: string[] = []
  for (const word of text.normalize("NFKC").match(TERM) ?? []) {
    if (isCjk(word)) {
      const chars = Array.from(word)
      out.push(...chars, ...chars.slice(1).map((c, i) => chars[i] + c))
      continue
    }
    out.push(fold(word))
    const parts = word.split(/[._-]|(?<=[a-z])(?=[A-Z])/)
    if (parts.length > 1) out.push(...parts.map(fold))
  }
  return out
}

/** How many terms of each kind. Each kind is weighed against its own average: the characters and pairs of a Chinese
 *  example do not make the section around it longer to an English query. */
interface Length {
  readonly words: number
  readonly cjk: number
}
interface Entry {
  readonly id: string
  readonly page: DocPage
  readonly section: DocSection
  readonly tf: ReadonlyMap<string, number>
  readonly length: Length
}
interface Index {
  readonly entries: readonly Entry[]
  readonly df: ReadonlyMap<string, number>
  readonly average: Length
}

const K1 = 1.2
const B = 0.75

/** The index over the corpus: a section is its page's title and its heading (each counted twice: a heading is the
 *  section's own summary) and its text. */
export const indexOf = (pages: readonly DocPage[]): Index => {
  const entries: Entry[] = []
  const df = new Map<string, number>()
  for (const page of pages)
    for (const section of page.sections) {
      const words = [
        ...tokens(page.title),
        ...tokens(section.heading),
        ...tokens(section.heading),
        ...tokens(section.text),
      ]
      const tf = new Map<string, number>()
      for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1)
      for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1)
      const id = section.anchor ? `${page.id}#${section.anchor}` : page.id
      const cjk = words.filter(isCjk).length
      entries.push({ id, page, section, tf, length: { words: words.length - cjk, cjk } })
    }
  const mean = (kind: keyof Length) => entries.reduce((n, e) => n + e.length[kind], 0) / Math.max(1, entries.length)
  return { entries, df, average: { words: mean("words"), cjk: mean("cjk") } }
}

/** The ranked sections for a query, best first. */
export const rank = (index: Index, query: string) => {
  const words = [...new Set(tokens(query))]
  const n = index.entries.length
  return index.entries
    .map((e) => {
      let score = 0
      for (const w of words) {
        const f = e.tf.get(w)
        if (!f) continue
        const df = index.df.get(w) ?? 0
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
        const kind = isCjk(w) ? "cjk" : "words"
        score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * e.length[kind]) / index.average[kind]))
      }
      return { entry: e, score }
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
}

/** A window of the text around the query's first word found in it. In a query with CJK text a pair is looked for first,
 *  the most particular thing it names, and a lone character last: 色 is in 角色 and in 颜色 alike. */
export const snippet = (text: string, query: string, width = 160): string => {
  const flat = text.replace(/\s+/g, " ")
  const lower = foldAscii(flat)
  const terms = tokens(query)
  const first = (kind: "pair" | "word" | "character") =>
    Math.min(
      ...terms
        .filter((w) => kind === (!isCjk(w) ? "word" : Array.from(w).length > 1 ? "pair" : "character"))
        .map((w) => lower.indexOf(w))
        .filter((i) => i >= 0),
    )
  const match = [first("pair"), first("word"), first("character")].find(Number.isFinite) ?? 0
  const before = Math.min(match, Math.floor(width / 3))
  return snippetAt(flat, match, match, before, width - before)
}

// Following a known skill link needs only the module. Segment and rank the manual on the first search.
const corpus = Effect.promise(async () => (await import("./docs-corpus.ts")).PAGES)
let loaded: Index | undefined
/** The pages this call may see: a role reads none it has switched off, in a script no more than by hand. */
const visible = (pages: readonly DocPage[], { withheldDocs }: OpContext) =>
  withheldDocs?.size ? pages.filter((p) => !withheldDocs.has(p.id)) : pages

const READ_CHARS = 12_000

export const docsSearchOp = /* @__PURE__ */ defineOp({
  name: "docs.search",
  title: "Search the manual",
  description:
    "Search the English handbook and card-author guide by keyword or identifier. Use docs.read on a ranked section id for the full text.",
  input: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1)),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  }),
  output: Schema.Struct({
    hits: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        page: Schema.String,
        title: Schema.String,
        heading: Schema.String,
        snippet: Schema.String,
        score: Schema.Finite,
      }),
    ),
  }),
  effects: {},
  tier: "direct",
  run: ({ query, limit = 5 }, { withheldDocs }) =>
    Effect.map(corpus, (pages) => ({
      hits: rank((loaded ??= indexOf(pages)), query)
        .filter(({ entry }) => !withheldDocs?.has(entry.page.id))
        .slice(0, limit)
        .map(({ entry, score }) => ({
          id: entry.id,
          page: entry.page.id,
          title: entry.page.title,
          heading: entry.section.heading,
          snippet: snippet(entry.section.text, query),
          score: Math.round(score * 100) / 100,
        })),
    })),
})

export const docsReadOp = /* @__PURE__ */ defineOp({
  name: "docs.read",
  title: "Read the manual",
  description: "Read a page by docs.list id or a section by docs.search id. Continue at nextOffset when present.",
  input: Schema.Struct({
    id: Schema.String,
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  output: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    text: Schema.String,
    nextOffset: Schema.optionalKey(Schema.Int),
  }),
  effects: {},
  tier: "direct",
  run: ({ id, offset = 0 }, ctx) =>
    Effect.flatMap(corpus, (pages) => {
      const [pageId, anchor] = id.split("#")
      const page = visible(pages, ctx).find((p) => p.id === pageId)
      const section = anchor === undefined ? undefined : page?.sections.find((s) => s.anchor === anchor)
      if (!page || (anchor !== undefined && !section))
        return Effect.fail(
          new Rejected({ message: `docs.read: no page or section ${id}; docs.search or docs.list gives the ids` }),
        )
      const whole = section
        ? section.text
        : page.sections.map((s) => (s.anchor ? `## ${s.heading}\n\n${s.text}` : s.text)).join("\n\n")
      const text = whole.slice(offset, offset + READ_CHARS)
      return Effect.succeed({
        id,
        title: section ? `${page.title} · ${section.heading}` : page.title,
        text,
        ...(offset + READ_CHARS < whole.length && { nextOffset: offset + READ_CHARS }),
      })
    }),
})

export const docsListOp = /* @__PURE__ */ defineOp({
  name: "docs.list",
  title: "The manual's pages",
  description: "List handbook and card-author page ids, titles, summaries and section headings for docs.read.",
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    pages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        description: Schema.optionalKey(Schema.String),
        sections: Schema.Array(Schema.String),
      }),
    ),
  }),
  effects: {},
  tier: "direct",
  run: (_, ctx) =>
    Effect.map(corpus, (pages) => ({
      pages: visible(pages, ctx).map((p) => ({
        id: p.id,
        title: p.title,
        ...(p.description && { description: p.description }),
        sections: p.sections.filter((s) => s.anchor).map((s) => s.heading),
      })),
    })),
})
