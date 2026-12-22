/// <reference types="bun" />
import type { Card } from "../src/card.ts"

/** A card's text as a value: YAML, and JSON with it (a JSON document is a YAML one). Not yet decoded. */
export const parseCard = (text: string): unknown => Bun.YAML.parse(text)

/** Text that reads the same as a literal block: several lines, the first with words at its margin, and none of the
 *  characters or space-only lines a block would lose or fold. */
const blockable = (s: string): boolean =>
  /^[\S\u3000].*\n/.test(s) && !/[^\P{Cc}\n\t]|[\p{Cs}\u2028\u2029\ufeff]|^[ \t]+$/mu.test(s) && /\S\n?$/.test(s)

/** A card as the text a card file holds: `parseCard(printCard(card))` decodes to the same card. Text of several lines
 *  is a literal block (`|`), as a person writes it: `Bun.YAML.stringify` alone puts it on one line, its breaks as `\n`. */
export const printCard = (card: Card): string => {
  const texts: string[] = []
  const mark = `block-${crypto.randomUUID()}-`
  const marked = JSON.parse(JSON.stringify(card), (_, v: unknown) =>
    typeof v === "string" && blockable(v) ? `${mark}${texts.push(v) - 1}` : v,
  )
  return Bun.YAML.stringify(marked, null, 2).replace(
    new RegExp(`^((?: |- )*)(.*?)"?${mark}(\\d+)"?$`, "gm"),
    (_, lead: string, key: string, n: string) => {
      const text = texts[Number(n)]
      const pad = " ".repeat(lead.length + (key ? 2 : 0))
      const body = text.replace(/\n$/, "").replace(/^(?=.)/gm, pad)
      return `${lead}${key}|${text.endsWith("\n") ? "" : "-"}\n${body}`
    },
  )
}
