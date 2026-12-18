// What the background passes after a turn (motifs.ts, dreamer.ts) stand on, and how they tell it still stands.
import { prose } from "../../journal.ts"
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

/** What a background pass may stand on, by what it reads. Never a node whose prose is still `pending` (its run holds
 *  the story; a retry writing prose later changes the node, and `sameScene` drops a pass begun before it). Then the
 *  material: the motifs read the prose; the dream and the handoff read the branch as the model's transcript carries
 *  it, so they need a scene the node established (prose, or explicit facts) or a narrative line its acts told. A purely
 *  internal step (an act with nothing to tell, no prose, no facts) starts nothing. */
export const standsFor = {
  motifs: (t: Turn) => t.proseStatus !== "pending" && !!prose(t).trim(),
  transcript: (t: Turn) =>
    t.proseStatus !== "pending" &&
    (!!prose(t).trim() ||
      t.facts !== undefined ||
      !!t.pre?.narrative?.length ||
      !!t.amendments?.some((a) => a.kind === "act" && a.narrative?.length)),
}
