import type { PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The shelf's prepared cards (runtime assembly.ts `PreparedCard`), by card id: a card with a live session (`live`) is
// always kept, being read on every request of its stories; the others are what was browsed lately, kept while their
// weights (`bytes`, the stored JSON's length) sum to no more than `budget`, the least recently read dropped first.
// A plain synchronous Map: the shelf reads it at the synchronous storage boundary (bun:sqlite, the app's /__db), and
// the pinning and the weighing are its own rules, not an Effect cache's.

/** The browse pool's ceiling: two cards at the gate's ceiling (runtime library.ts `CARD_BYTES`, 32 MB). */
export const PREPARED_BYTES = 64 * 1024 * 1024

export const preparedCache = ({
  budget = PREPARED_BYTES,
  live,
}: {
  budget?: number
  live: (id: CardId) => boolean
}) => {
  const held = new Map<CardId, PreparedCard>() // insertion order is recency
  let totalBytes = 0
  /** The weight of the cards no live session holds. */
  const inactiveBytes = () => {
    let n = 0
    for (const [id, p] of held) if (!live(id)) n += p.bytes
    return n
  }
  /** Down to the budget, the least recently read inactive card first. */
  const trim = () => {
    if (totalBytes <= budget) return
    let bytes = inactiveBytes()
    for (const [id, p] of held) {
      if (bytes <= budget) return
      if (live(id)) continue
      held.delete(id)
      totalBytes -= p.bytes
      bytes -= p.bytes
    }
  }
  return {
    get: (id: CardId): PreparedCard | undefined => {
      const p = held.get(id)
      if (p) {
        held.delete(id)
        held.set(id, p)
      }
      return p
    },
    set: (id: CardId, p: PreparedCard) => {
      const prev = held.get(id)
      if (prev) {
        totalBytes -= prev.bytes
        held.delete(id)
      }
      held.set(id, p)
      totalBytes += p.bytes
      trim()
    },
    delete: (id: CardId) => {
      const prev = held.get(id)
      if (!prev) return
      held.delete(id)
      totalBytes -= prev.bytes
    },
    trim,
    inactiveBytes,
    has: (id: CardId) => held.has(id),
    /** The cards held, without touching their recency. */
    ids: (): CardId[] => [...held.keys()],
  }
}
export type PreparedCache = ReturnType<typeof preparedCache>
