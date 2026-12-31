import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { revisionClock, type RevisionClock } from "@effect-tavern/runtime/src/revision.ts"

/** Each story's revision clock (runtime revision.ts), kept across its sessions (one evicted and opened again reads on
 *  from where it stood) and new each process: a revision read before a restart is never current after it. */
export const revisionClocks = () => {
  const epoch = crypto.randomUUID().slice(0, 8)
  const clocks = new Map<StoryId, RevisionClock>()
  const of = (id: StoryId): RevisionClock => {
    let c = clocks.get(id)
    if (!c) clocks.set(id, (c = revisionClock(epoch)))
    return c
  }
  return {
    of,
    now: (id: StoryId) => of(id).now(),
    /** A story's own metadata written (`PATCH /stories/:id`): its choices (pack, persona, narrator, palette, products,
     *  names) or title move what a reader paints and the revision with it; a star does not. */
    patched: (id: StoryId, change: object) => {
      if (Object.keys(change).some((k) => k !== "starred")) of(id).tick()
    },
  }
}
