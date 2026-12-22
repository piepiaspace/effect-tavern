// A card's file text: what is written reads back as the same card, and prose is written as prose.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { Schema } from "effect"
import { CardId } from "../src/ids.ts"
import type { Card } from "../src/card.ts"
import { parseCard, printCard } from "../support/yaml.ts"
import { full } from "./cards/index.ts"

const cardOf = (text: string): Card => ({
  id: CardId.make("t"),
  persona: { text },
  fiction: [{ id: "a", text }],
  greetings: [{ title: text, text }],
  lore: [{ id: "b", layers: [text, "x", text] }],
  guard: [text],
})

it("prose of several lines is written as a literal block, wherever it sits", () => {
  const indented = cardOf("　　雨落。\n　　天晴。")
  assert.ok(printCard(indented).includes("|-\n    　　雨落。"))
  assert.deepEqual(parseCard(printCard(indented)), indented)
  const text = printCard(cardOf('她说："走。"\n\n  # 雨\n门开了。'))
  assert.ok(!text.includes("\\n"), text)
  assert.ok(text.includes('persona:\n  text: |-\n    她说："走。"\n\n      # 雨\n    门开了。\n'), text)
  assert.deepEqual(parseCard(printCard(full)), JSON.parse(JSON.stringify(full)))
})

const Piece = Schema.Literals([
  "雨",
  "a",
  " ",
  "  ",
  "\n",
  "\n\n",
  "\t",
  "#",
  ": ",
  "- ",
  "---",
  "...",
  "|",
  '"',
  "'",
  "\\n",
  "{{user}}",
  "\r",
  "%",
  "&x",
  "*x",
  "\u2028",
  "\u0007",
  "\u200d",
  "👩‍🚀",
  "\ufeff",
])
it.prop("any text reads back as it was written", [Schema.Array(Piece)], ([pieces]) => {
  const card = cardOf(pieces.join(""))
  assert.deepEqual(parseCard(printCard(card)), card)
})
