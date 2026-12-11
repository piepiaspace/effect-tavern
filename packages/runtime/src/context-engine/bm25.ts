// Zero-dependency Intl.Segmenter + title-weighted Okapi BM25 over authorized lore candidates.

export interface Bm25Document {
  readonly id: string
  readonly title: string
  readonly summary?: string
  readonly body: string
}

export interface Bm25Hit<T extends Bm25Document> {
  readonly doc: T
  readonly score: number
}

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : undefined

/** Segment text into lowercase word/CJK tokens, stripping punctuation and whitespace. */
const segmentTokens = (text: string): string[] => {
  const clean = text.trim().toLowerCase()
  if (!clean) return []
  if (!segmenter) {
    return clean.split(/[^a-z0-9\u4e00-\u9fff]+/i).filter(Boolean)
  }
  const out: string[] = []
  for (const seg of segmenter.segment(clean)) {
    if (!seg.isWordLike) continue
    const token = seg.segment.trim()
    if (token) out.push(token)
  }
  return out
}

const termFreq = (tokens: readonly string[]): Map<string, number> => {
  const tf = new Map<string, number>()
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
  return tf
}

const K1 = 1.5
const B = 0.75
const TITLE_WEIGHT = 3.0
const SUMMARY_WEIGHT = 1.8
const BODY_WEIGHT = 1.0

/** Rank authorized lore documents with title-weighted Okapi BM25 (returns top `limit` hits with score > 0). */
export const searchBm25 = <T extends Bm25Document>(query: string, docs: readonly T[], limit = 8): Bm25Hit<T>[] => {
  const qTokens = [...new Set(segmentTokens(query))]
  if (!qTokens.length || !docs.length || limit <= 0) return []

  const indexed = docs.map((doc) => {
    const titleTokens = segmentTokens(doc.title)
    const summaryTokens = doc.summary ? segmentTokens(doc.summary) : []
    const bodyTokens = segmentTokens(doc.body)
    const titleTf = termFreq(titleTokens)
    const summaryTf = termFreq(summaryTokens)
    const bodyTf = termFreq(bodyTokens)
    const allTerms = new Set([...titleTf.keys(), ...summaryTf.keys(), ...bodyTf.keys()])
    // Weighted length keeps BM25 normalization balanced across title/summary/body
    const dl =
      titleTokens.length * TITLE_WEIGHT + summaryTokens.length * SUMMARY_WEIGHT + bodyTokens.length * BODY_WEIGHT
    return { doc, titleTf, summaryTf, bodyTf, allTerms, dl: Math.max(1, dl) }
  })

  const N = indexed.length
  const avgdl = indexed.reduce((sum, d) => sum + d.dl, 0) / N

  const df = new Map<string, number>()
  for (const term of qTokens) {
    let count = 0
    for (const d of indexed) if (d.allTerms.has(term)) count++
    df.set(term, count)
  }

  const hits: Bm25Hit<T>[] = []
  for (const item of indexed) {
    let score = 0
    for (const term of qTokens) {
      const n = df.get(term) ?? 0
      if (n === 0) continue
      const tf =
        (item.titleTf.get(term) ?? 0) * TITLE_WEIGHT +
        (item.summaryTf.get(term) ?? 0) * SUMMARY_WEIGHT +
        (item.bodyTf.get(term) ?? 0) * BODY_WEIGHT
      if (tf === 0) continue
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (item.dl / avgdl))))
    }
    if (score > 0) hits.push({ doc: item.doc, score })
  }

  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, limit)
}
