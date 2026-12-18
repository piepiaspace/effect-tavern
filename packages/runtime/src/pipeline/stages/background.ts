// What the background passes after a turn (motifs.ts, dreamer.ts) stand on, and how they tell it still stands.
import type { Turn } from "../../session.ts"

/** The same turn as far as a background pass goes: what the passes themselves write on the node (motifs, notes, the
 *  dreamt mark, the handoff) lands beside each other and invalidates none, while prose/state/stage amendments do. */
export const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const { motifs: _ma, noteOps: _oa, dreamt: _da, handoff: _ha, stageRevision: _sa, ...x } = a
  const { motifs: _mb, noteOps: _ob, dreamt: _db, handoff: _hb, stageRevision: _sb, ...y } = b
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]) as Set<keyof typeof x>
  return [...keys].every((k) => x[k] === y[k])
}

/** A turn whose prose stands whole and whose record settled: what a background pass may stand on. */
export const settled = (t: Turn) =>
  (t.proseStatus === "generated" || t.proseStatus === "supplied" || t.proseStatus === "omitted") &&
  !t.over &&
  (!t.stages?.record || t.stages.record.status === "committed")
