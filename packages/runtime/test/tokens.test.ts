// The estimate against the counts Anthropic's count_tokens gave for real card prose (Haiku 5.5, 2026-10-24). The estimate
// reads nothing of a text but how many of its characters are CJK, so a text measured then stands here as its make-up:
// that many CJK characters and that many others.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { tokens } from "../src/tokens.ts"

const within = (est: number, real: number, pct: number) => Math.abs(est - real) / real <= pct
const made = (cjk: number, other: number) => "字".repeat(cjk) + "a".repeat(other)
const en =
  "The road winds on through the bamboo, and you hear someone walking over fallen leaves far away. A keeps the player at arm's length until the bond is earned; the swordsman says little, and what he says is measured. ".repeat(
    6,
  )
test("the estimate stays close to the real token counts", () => {
  for (const [name, text, real] of [
    ["a long opening", made(891, 27), 1129],
    ["a short opening", made(547, 25), 692],
    ["a character's description", made(1253, 13), 1570],
    ["English prose", en, 390],
  ] as const) {
    assert.ok(within(tokens(text), real, 0.05), `${name}: ${tokens(text)} vs ${real}`)
  }
  assert.equal(tokens(""), 0)
})
