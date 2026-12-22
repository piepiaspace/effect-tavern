// Whole chunks between spaces and punctuation; a CJK chunk found nowhere (an unspaced phrase such as 拉毗的过去) falls
// back to its character bigrams. No word segmenter: ICU splits unknown names into single characters.
export const termsOf = (q: string, haystacks: readonly string[]) => [
  ...new Set(
    q
      .toLowerCase()
      .split(/[\p{P}\p{Z}\s]+/u)
      .filter(Boolean)
      .flatMap((c) => {
        const cs = Array.from(c)
        const unmatched = /\p{Script=Han}/u.test(c) && cs.length > 2 && !haystacks.some((h) => h.includes(c))
        return unmatched ? cs.slice(1).map((ch, i) => cs[i] + ch) : [c]
      }),
  ),
]

export const countOccurrences = (h: string, t: string): number => {
  if (!t) return 0
  let n = 0
  let pos = 0
  while ((pos = h.indexOf(t, pos)) !== -1) {
    n++
    pos += t.length
  }
  return n
}
