import type { Card } from "./card.ts"
import { assemble, preparedOf, type PreparedCard } from "./assembly.ts"
import { shown, type Rows } from "./layer.ts"
import { cardLogicSource } from "./state.ts"

/** What a client draws a card by: metadata and visible structure, never prompt-only text. */
export const cardView = (card: Card | PreparedCard, rows: Rows = {}) => {
  const a = assemble(preparedOf(card), rows)
  const { prepared } = a
  const c = prepared.card
  return {
    meta: prepared.meta,
    greetings: prepared.greetings,
    ...(c.state !== undefined && { state: c.state }),
    ...(c.logic !== undefined && { logic: cardLogicSource(c.logic) }),
    fiction: prepared.fiction,
    catalogs: a.catalogs.length ? a.catalogs : c.catalogs,
    ...(prepared.views.length && { views: prepared.views }),
    ...(c.media !== undefined && { media: c.media }),
    layer: shown(a.resolved),
    timelineKey: a.timelineKey,
  }
}
