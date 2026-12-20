import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { hunks, lineDiff, tally } from "../src/diff.ts"
import { outline } from "../src/outline.ts"

const marks = (a: string, b: string) =>
  lineDiff(a, b)
    .map((l) => (l.kind === "same" ? " " : l.kind === "del" ? "-" : "+") + l.text)
    .join("\n")

test("a line diff keeps what stayed and names what left and came", () => {
  assert.equal(marks("a\nb\nc", "a\nx\nc"), " a\n-b\n+x\n c")
  assert.equal(marks("a", "a"), " a")
  assert.equal(marks("", "a"), "-\n+a")
  assert.equal(marks("a\nb\nc\nd", "b\nd\ne"), "-a\n b\n-c\n d\n+e")
  assert.deepEqual(tally(lineDiff("a\nb", "b\nc\nd")), { add: 2, del: 1 })
})

test("both sides are read back whole from a diff", () => {
  const a = "one\ntwo\nthree\nfour\nfive"
  const b = "zero\ntwo\nthree\n4\nfive\nsix"
  const d = lineDiff(a, b)
  const side = (drop: string) =>
    d
      .filter((l) => l.kind !== drop)
      .map((l) => l.text)
      .join("\n")
  assert.equal(side("add"), a)
  assert.equal(side("del"), b)
})

test("hunks leave out the long unchanged runs", () => {
  const a = Array.from({ length: 20 }, (_, i) => `l${i}`)
  const b = a.with(10, "changed")
  const out = hunks(lineDiff(a.join("\n"), b.join("\n")), 1)
  assert.deepEqual(
    out.map((l) => l?.text ?? null),
    ["l9", "l10", "changed", "l11"],
  )
  const two = hunks(lineDiff(a.join("\n"), a.with(2, "x").with(15, "y").join("\n")), 0)
  assert.deepEqual(
    two.map((l) => l?.text ?? null),
    ["l2", "x", null, "l15", "y"],
  )
})

test("an outline reads a value without JSON's punctuation", () => {
  assert.equal(
    outline({
      id: "ferry",
      n: 2,
      ok: true,
      none: null,
      tags: ["a", "b"],
      text: "one\ntwo",
      empty: [],
      deep: { k: {} },
    }),
    [
      "id: ferry",
      "n: 2",
      "ok: true",
      "none: null",
      "tags:",
      "  - a",
      "  - b",
      "text: |",
      "  one",
      "  two",
      "empty: []",
      "deep:",
      "  k: {}",
    ].join("\n"),
  )
  assert.equal(outline([{ a: 1, b: { c: 2 } }, { a: 3 }]), ["- a: 1", "  b:", "    c: 2", "- a: 3"].join("\n"))
  assert.equal(outline("plain"), "plain")
  assert.equal(outline([]), "[]")
})
