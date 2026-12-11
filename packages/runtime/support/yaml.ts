/// <reference types="bun" />
import type { Card } from "../src/card.ts"

/** A card's text as a value: YAML, and JSON with it (a JSON document is a YAML one). Not yet decoded. */
export const parseCard = (text: string): unknown => Bun.YAML.parse(text)
/** A card as the text a card file holds: `parseCard(printCard(card))` decodes to the same card. */
export const printCard = (card: Card): string => Bun.YAML.stringify(card, null, 2)
