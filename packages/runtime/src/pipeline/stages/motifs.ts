import { Effect } from "effect"
import type { ContextEngine } from "../../context-engine/index.ts"
import { recentScenes } from "../../context-engine/shared.ts"
import { transcriptEpoch } from "../../epoch.ts"
import type { NodeId } from "../../ids.ts"
import type { ExecutionPlan } from "../../plan.ts"
import type { Events } from "../../session.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { echoEnabled } from "../motifs.ts"
import type { Routes } from "../routes.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import { sameScene, standsFor } from "./background.ts"

/** After a turn settles: the imagery recent scenes keep reaching for, for the next narration and polish to avoid.
 *  It looks back only; nothing here guesses what the player does next. */
export const motifsFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
  planAt: (id: NodeId) => ExecutionPlan["stages"],
  routes: Routes,
) => {
  /** Nodes are immutable and replaced on amendment. Compare the captured branch immediately before the synchronous
   *  write, even if a provider returns after cancellation. */
  const prepareMotifs = (nodeId: NodeId, active: () => boolean): Events | undefined => {
    const path = story.chain(nodeId)
    const node = path.at(-1)!
    // motifs are for the next turn's prose: a node that ends the story has none after it
    if (!standsFor.motifs(node) || node.over || !planAt(nodeId).offstage) return
    // motifs are the wording prose keeps reaching for: they count and read prose alone (context-engine/shared.ts
    // `recentScenes`), and a step that wrote none, its interlude included, is passed over
    if (recentScenes(transcriptEpoch(path)).length < 3 || !echoEnabled(scene.layer.polish?.echo)) return
    // A dormant rule alone never starts a model call.
    if (node.polished === undefined && !calls.hasDecision()) return
    // nobody asked for this pass, so with no model to run on it is not begun
    if (!routes.bound("motifs")) return
    const current = () => active() && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const motifs = yield* contextEngine
            .prepareMotifs({ path, node, pre: scene.derived.at(path).context() })
            .pipe(bound(calls, emit))
          // A quiet turn adds nothing to the branch. Rerecord already invalidated the machine's previous outputs.
          if (!motifs.length || !current()) return
          const change = scene.amend(nodeId, (cur) => ({ node: { ...cur, motifs }, fold: false, quiet: true }), emit)!
          yield* emit({ kind: "change", ...change })
        }),
      (left) => {
        if (left.length && current()) story.file(nodeId, left)
      },
    )
  }
  return { prepareMotifs }
}
