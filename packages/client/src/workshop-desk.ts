// What the workshop holds of the open card and has not saved (#370): workshop.tsx sets it while a card is on its desk. A
// line to Agent beside it, and a draft of Agent's going into the card, wait for it, since both read the card off the
// shelf.
import { registry } from "./atom.ts"
import { page } from "./tab-state.ts"

export const workshopDesk: {
  flush?: () => Promise<boolean>
  lock?: <T>(run: () => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false }>
} = {}
const onDesk = () => registry.get(page) === "manuscript"
/** Writes what is unsaved. False when the save did not go through, and says so itself; nothing with no card open. */
export const flushDesk = (): Promise<boolean> | undefined => (onDesk() ? workshopDesk.flush?.() : undefined)
/** Lock the open card desk while an external draft apply/reload runs against the shelf, flushing pending edits first. */
export const withDeskLock = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
  if (!onDesk() || !workshopDesk.lock) return run()
  const res = await workshopDesk.lock(run)
  return res.ok ? res.value : undefined
}
