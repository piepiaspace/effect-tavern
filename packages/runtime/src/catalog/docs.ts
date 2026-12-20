// The tavern's own manual, asked on demand instead of riding along in every conversation: `docs.search` ranks its
// sections (BM25 over words cut by Intl.Segmenter, so Chinese reads as words and not as one run), `docs.read` returns
// one section or a whole page, `docs.list` the pages. The corpus is a module compiled by tools/docs-index.ts and loaded
// at the first call (the app ships it as a lazy file beside its server, web/bundle.ts); its index is built once, here,
// by the host's own segmenter, so a query and the text it searches are always cut alike.
import { Effect, Schema } from "effect"
import { foldAscii, snippetAt } from "../context-engine/evidence.ts"
import { Rejected } from "../rejected.ts"
import { defineOp } from "./op.ts"

export interface DocSection {
  readonly anchor: string
  readonly heading: string
  readonly text: string
}
export interface DocPage {
  readonly id: string
  readonly lang: "en" | "zh"
  readonly title: string
  readonly description?: string
  readonly sections: readonly DocSection[]
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const segmenter =
  typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined

const fold = (word: string) => {
  const w = word.normalize("NFKC").toLowerCase()
  // a plural's s, so `cards` finds `card`
  return /^[a-z]{3,}s$/.test(w) && !w.endsWith("ss") ? w.slice(0, -1) : w
}

/** The words of a text: Intl.Segmenter's word-like segments (a regex split where a host lacks it), folded; a CJK
 *  word also gives its characters, so a word the segmenter cut otherwise in the query still meets the text. */
export const tokens = (text: string): string[] => {
  const words = segmenter
    ? [...segmenter.segment(text)].filter((s) => s.isWordLike).map((s) => s.segment)
    : (text.match(/[\p{L}\p{N}_]+/gu) ?? [])
  const out: string[] = []
  for (const word of words) {
    const w = fold(word)
    out.push(w)
    if (w.length > 1 && CJK.test(w)) for (const ch of w) if (CJK.test(ch)) out.push(ch)
  }
  return out
}

interface Entry {
  readonly id: string
  readonly page: DocPage
  readonly section: DocSection
  readonly tf: ReadonlyMap<string, number>
  readonly length: number
}
interface Index {
  readonly entries: readonly Entry[]
  readonly df: ReadonlyMap<string, number>
  readonly avgLength: number
}

const K1 = 1.2
const B = 0.75

/** The index over the corpus: a section is its page's title and its heading (each counted twice: a heading is the
 *  section's own summary) and its text. */
const indexOf = (pages: readonly DocPage[]): Index => {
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
      entries.push({ id, page, section, tf, length: words.length })
    }
  const avgLength = entries.reduce((n, e) => n + e.length, 0) / Math.max(1, entries.length)
  return { entries, df, avgLength }
}

/** The ranked sections for a query, best first. */
const rank = (index: Index, query: string, lang?: "en" | "zh") => {
  const words = [...new Set(tokens(query))]
  const n = index.entries.length
  return index.entries
    .filter((e) => !lang || e.page.lang === lang || e.page.id.startsWith("skill/"))
    .map((e) => {
      let score = 0
      for (const w of words) {
        const f = e.tf.get(w)
        if (!f) continue
        const df = index.df.get(w) ?? 0
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
        score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * e.length) / index.avgLength))
      }
      return { entry: e, score }
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
}

/** A window of the text around the query's first word found in it. */
const snippet = (text: string, query: string, width = 160): string => {
  const flat = text.replace(/\s+/g, " ")
  const lower = foldAscii(flat)
  const at = Math.min(
    ...tokens(query)
      .map((w) => lower.indexOf(w))
      .filter((i) => i >= 0),
    flat.length,
  )
  const match = at < flat.length ? at : 0
  const before = Math.min(match, Math.floor(width / 3))
  return snippetAt(flat, match, match, before, width - before)
}

// Following a known skill link needs only the module. Segment and rank the manual on the first search.
const corpus = Effect.promise(async () => (await import("./docs-corpus.ts")).PAGES)
let loaded: Index | undefined

const Lang = Schema.Literals(["en", "zh"])
const READ_CHARS = 12_000

export const docsSearchOp = /* @__PURE__ */ defineOp({
  name: "docs.search",
  title: "Search the manual",
  description:
    "Search Effect Tavern's own manual (playing, models and hats, writing cards and their schema, views, the glossary) in English or Chinese. Returns the best sections with a snippet each; read one whole with docs.read. Use it before answering how the tavern works or how a card field is written.",
  input: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1)),
    /** Filter localized manual pages. Shared skills are searchable in either language. */
    lang: Schema.optionalKey(Lang),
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
  run: ({ query, lang, limit = 5 }) =>
    Effect.map(corpus, (pages) => ({
      hits: rank((loaded ??= indexOf(pages)), query, lang)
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
  description:
    "Read a section of the manual by the id docs.search gave (`zh/play/models#帽子`), or a whole page by its id (`skill/card-author/schema`). Long text comes in parts: pass the nextOffset it returns to read on.",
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
  run: ({ id, offset = 0 }) =>
    Effect.flatMap(corpus, (pages) => {
      const [pageId, anchor] = id.split("#")
      const page = pages.find((p) => p.id === pageId)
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
  description:
    "Manual pages by id, title, description and headings. Both languages include the shared English skill/card-author pages. Read any id with docs.read.",
  input: Schema.Struct({ lang: Schema.optionalKey(Lang) }),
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
  run: ({ lang }) =>
    Effect.map(corpus, (pages) => ({
      pages: pages
        .filter((p) => !lang || p.lang === lang || p.id.startsWith("skill/"))
        .map((p) => ({
          id: p.id,
          title: p.title,
          ...(p.description && { description: p.description }),
          sections: p.sections.filter((s) => s.anchor).map((s) => s.heading),
        })),
    })),
})
