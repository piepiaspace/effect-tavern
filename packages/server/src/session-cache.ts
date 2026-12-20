// The library's open sessions (library.ts), by story, most recently used last. A pinned one (a run in flight, a failure
// nobody has heard yet, or a story's background work: its holder's `pinned`, runtime run-gate.ts and story-turn.ts) is
// never dropped; of the idle ones at most `capacity` stay, the least recently used dropped first. Whatever leaves, evicted or deleted, is handed to `dropped`. A dropped
// story opens again cold on its next request, reading its nodes. A plain synchronous Map, for the same reasons as the
// shelf's prepared cards (prepared-cache.ts).

/** Idle sessions kept: a player's handful of stories open at once, with room to go back and forth. */
export const SESSIONS = 12

export const sessionCache = <K, V>({
  capacity = SESSIONS,
  pinned,
  dropped = () => {},
}: {
  capacity?: number
  pinned: (v: V) => boolean
  dropped?: (v: V) => void // after it left, evicted or deleted
}) => {
  const held = new Map<K, V>() // insertion order is recency
  const idle = () => {
    let n = 0
    for (const v of held.values()) if (!pinned(v)) n++
    return n
  }
  /** Down to `capacity` idle sessions, the least recently used first; pinned ones stay whatever their age. */
  const evict = () => {
    if (held.size <= capacity) return
    let n = idle()
    if (n <= capacity) return
    const out: V[] = []
    for (const [k, v] of held) {
      if (n <= capacity) break
      if (pinned(v)) continue
      held.delete(k)
      out.push(v)
      n--
    }
    for (const v of out) dropped(v)
  }
  return {
    /** The session, now the most recently used. */
    get: (k: K): V | undefined => {
      const v = held.get(k)
      if (v !== undefined) {
        held.delete(k)
        held.set(k, v)
      }
      return v
    },
    /** Without touching its recency. */
    peek: (k: K): V | undefined => held.get(k),
    set: (k: K, v: V) => {
      held.delete(k)
      held.set(k, v)
      evict()
    },
    /** Gone, and `dropped` told: a deletion leaves the cache as an eviction does. */
    delete: (k: K) => {
      const v = held.get(k)
      if (v === undefined) return
      held.delete(k)
      dropped(v)
    },
    /** Run when a session may have gone idle (its turn ended): it now counts against the capacity. */
    evict,
    entries: () => held.entries(),
    values: () => held.values(),
    idle,
  }
}
export type SessionCache<K, V> = ReturnType<typeof sessionCache<K, V>>
