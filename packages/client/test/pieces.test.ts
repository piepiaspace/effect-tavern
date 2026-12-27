// The marks a search cuts (stories.ts `pieces`): the same cuts as the plain rule read out loud (at each place the
// earliest word, of those the longest), and no word looked for again before the cut has passed it.
import assert from "node:assert/strict"
import { it, vi } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { fold, pieces } from "../src/stories.ts"

/** The rule with nothing remembered between two hits. */
const plainly = (text: string, q: readonly string[]) => {
  const words = q.map((w) => fold(w.trim())).filter(Boolean)
  const lower = fold(text)
  const out: { text: string; hit: boolean }[] = []
  let from = 0
  let at = 0
  while (words.length && at < text.length) {
    const longest = Math.max(0, ...words.filter((w) => lower.startsWith(w, at)).map((w) => w.length))
    if (!longest) {
      at++
      continue
    }
    if (at > from) out.push({ text: text.slice(from, at), hit: false })
    out.push({ text: text.slice(at, at + longest), hit: true })
    from = at += longest
  }
  if (from < text.length || !words.length) out.push({ text: text.slice(from), hit: false })
  return out
}

const BITS = ["a", "A", "ab", "aB", "aba", "b", "渡", "渡口", "口", "😀", "\ud83d", "\ude00", "İ", "é", " ", "\n"]
const joined = (maxLength: number) =>
  Arbitrary.array(Arbitrary.schema(Schema.Union([Schema.Literals(BITS), Schema.String.check(Schema.isMaxLength(2))])), {
    maxLength,
  }).pipe(Arbitrary.map((bits) => bits.join("")))

it.prop(
  "cuts as the plain rule does: words that overlap, share a start, repeat, are blank, or are half of a pair",
  { text: joined(40), words: Arbitrary.array(joined(3), { maxLength: 8 }) },
  ({ text, words }) => {
    const cut = pieces(text, words)
    assert.deepEqual(cut, plainly(text, words))
    assert.equal(cut.map((p) => p.text).join(""), text)
  },
  { arbitrary: { runs: 3000, size: 40 } },
)

it("looks for a word again only after the cut has passed it, and never for one that is nowhere", () => {
  const text = "the ferry waits at the crossing\n".repeat(2000)
  const words = ["the", "ferry", "nowhere", "absent", "missing", "crossing", "zq", "渡口"]
  const looks = vi.spyOn(String.prototype, "indexOf")
  try {
    const cut = pieces(text, words)
    const looked = looks.mock.calls.length
    const hits = cut.filter((p) => p.hit).length
    assert.equal(hits, 8000)
    assert.equal(looked, hits + words.length) // each hit moves one word on; each word is first looked for once
  } finally {
    looks.mockRestore()
  }
})
