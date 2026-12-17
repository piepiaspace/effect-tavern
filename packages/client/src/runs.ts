// The runs this client has read, counted: each action it sends and each turn in flight it attaches to on landing is the
// next (turn.ts; a reconnect reads the same run on). The one in flight is what a card view's `tavern.stop()` names
// (frontend snapshot.ts `runReaderControl`), and a stop naming any other run does nothing.
import { make, registry } from "./atom.ts"
import { working } from "./store.ts"

const runs = make(0)
export const nextRun = (): void => registry.update(runs, (n) => n + 1)
/** The run in flight, null when idle. */
export const runId = make((get) => (get(working) ? String(get(runs)) : null))
