// What the catalog's operations may read on this host, lent per call (runtime catalog/op.ts `OpPorts`): a shelved card
// with the player's rows on it, as a new story of it would read them. No port reads a secret.
import type { OpPorts } from "@effect-tavern/runtime/src/catalog/op.ts"
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Rows } from "@effect-tavern/runtime/src/layer.ts"
import type { PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import { Effect } from "effect"
import { Refused } from "./shelf.ts"

export const catalogPorts = (
  cards: { readonly prepared: (id: CardId) => PreparedCard },
  resolveRows: (card: Card, id: CardId) => { readonly rows: Rows },
): OpPorts => ({
  cards: {
    read: (id) =>
      Effect.sync(() => {
        try {
          const { card } = cards.prepared(id)
          return { card, rows: resolveRows(card, id).rows }
        } catch (e) {
          if (e instanceof Refused && e.code === "no-card") return undefined
          throw e
        }
      }),
  },
})
