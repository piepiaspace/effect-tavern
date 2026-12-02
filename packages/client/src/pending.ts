import { createStore } from "solid-js"

/** A control's own optimistic table: each key shows the value last asked of it until the write that asked it has
 *  landed (the write includes whatever re-read makes the confirmed value show it). A later ask on the same key
 *  supersedes an earlier one, so only the newest write clears its entry; a failed write drops just its key, back to
 *  the confirmed value. Nothing else on the page waits on it. */
export function pendingTable<V>() {
  const [table, setTable] = createStore<Record<string, { value: V; sequence: number }>>({})
  let sequence = 0
  return {
    /** The asked value for `key` while its write is out, else `confirmed`. */
    shown: (key: string, confirmed: V): V => (key in table ? table[key].value : confirmed),
    /** Show `value` for `key` now, then run `write`; resolves false when the write failed. */
    async ask(key: string, value: V, write: () => Promise<unknown>): Promise<boolean> {
      const order = ++sequence
      setTable((draft) => {
        draft[key] = { value, sequence: order }
      })
      try {
        await write()
        return true
      } catch {
        return false
      } finally {
        setTable((draft) => {
          if (draft[key]?.sequence === order) delete draft[key]
        })
      }
    },
  }
}
