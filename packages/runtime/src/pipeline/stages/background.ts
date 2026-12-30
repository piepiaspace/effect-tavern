// What the background passes after a turn (motifs.ts, dreamer.ts, media.ts) stand on, and how they tell it still stands.
import { prose } from "../../journal.ts"
import type { Turn } from "../../session.ts"

/** What the background passes themselves write on a node: it lands beside each other's and invalidates none. */
const OWN: ReadonlySet<keyof Turn> = new Set(["motifs", "noteOps", "dreamt", "generatedMedia", "stageRevision"])

/** The same turn as far as a pass over the branch's record goes: prose, state and stage amendments make it another. A
 *  pass that is shown a scene and answers to it alone compares what it was shown instead (media.ts `sceneRead`). */
export const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Turn>
  return [...keys].every((k) => OWN.has(k) || a[k] === b[k])
}

/** What a background pass may stand on, by what it reads. Never a node whose prose is still `pending` (its run holds
 *  the story; a retry writing prose later changes the node, and `sameScene` drops a pass begun before it). Then the
 *  material: the motifs and a turn's media read the prose; the dream reads the branch as the model's transcript carries it, so it needs a
 *  scene the node established (prose, or explicit facts) or a narrative line its acts told. A purely internal step (an
 *  act with nothing to tell, no prose, no facts) starts nothing. */
export const standsFor = {
  motifs: (t: Turn) => t.proseStatus !== "pending" && !!prose(t).trim(),
  transcript: (t: Turn) =>
    t.proseStatus !== "pending" &&
    (!!prose(t).trim() ||
      t.facts !== undefined ||
      !!t.pre?.narrative?.length ||
      !!t.amendments?.some((a) => a.kind === "act" && a.narrative?.length)),
}
