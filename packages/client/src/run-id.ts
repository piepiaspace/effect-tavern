// The run this client reads, as its server names it (server turn.ts): an action's first event, an attach's snapshot
// (wire.ts `Ends.run`, turn.ts). Every stop and skip this client sends for a run in flight names it, the reader's and a
// card view's alike (frontend snapshot.ts), so a late one never reaches the run after it.
import type { RunId } from "@effect-tavern/runtime/src/ids.ts"
import { make, registry } from "./atom.ts"
import { working } from "./turn-state.ts"

/** Null from the moment an action is sent until its run is named, and on a story left. */
export const run = make<RunId | null>(null)
/** The run in flight, named; null when idle or not named yet. */
export const runInFlight = make((get) => (get(working) ? get(run) : null))

/** The run in flight's id, as soon as its stream names it: a Stop or skip pressed between sending an action and hearing
 *  its id waits for that one event (the first its server sends) and goes to that run alone; one already named goes at
 *  once. Null when the stream ends unnamed. */
export const known = (): RunId | Promise<RunId | null> =>
  registry.get(run) ??
  new Promise((resolve) => {
    const offs = [
      registry.subscribe(run, (id) => id !== null && done(id)),
      registry.subscribe(working, (busy) => !busy && done(null)),
    ]
    const done = (id: RunId | null) => {
      for (const off of offs) off()
      resolve(id)
    }
  })
