import { Effect } from "effect"
import type { ContextEngine } from "../../context-engine/index.ts"
import { epoch } from "../../history.ts"
import type { NodeId } from "../../ids.ts"
import { prose } from "../../journal.ts"
import type { Events, Turn } from "../../session.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { echoEnabled } from "../motifs.ts"
import type { Scene } from "../scene.ts"
import { makeSignal } from "../signal.ts"
import type { StoryLog } from "../story.ts"

const recentSceneCount = (path: readonly Turn[]) => {
  let count = 0
  for (let i = path.length - 1; i >= 0 && count < 5; i--) {
    if (prose(path[i]).trim()) count++
  }
  return count
}

/** The same turn as far as its motifs go: the branch's notes are kept beside this work (dreamer.ts), on the same
 *  node, and neither waits for the other. */
const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const { noteOps: _a, dreamt: _b, handoff: _g, stageRevision: _e, ...x } = a
  const { noteOps: _c, dreamt: _d, handoff: _h, stageRevision: _f, ...y } = b
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]) as Set<keyof typeof x>
  return [...keys].every((k) => x[k] === y[k])
}

/** After a turn settles: the imagery recent scenes keep reaching for, for the next narration and polish to avoid.
 *  It looks back only; nothing here guesses what the player does next. */
export const motifsFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
) => {
  /** Nodes are immutable and replaced on amendment. Compare the captured branch immediately before the synchronous
   *  write, even if a provider returns after cancellation. */
  const prepareMotifs = (nodeId: NodeId, active: () => boolean): Events | undefined => {
    const path = story.chain(nodeId)
    const node = path.at(-1)!
    if (node.end !== "end" || (node.stages?.record && node.stages.record.status !== "committed")) return
    if (recentSceneCount(epoch(path)) < 3 || !echoEnabled(scene.layer().polish?.echo)) return
    // A dormant rule alone never starts a model call.
    if (node.rawProse === undefined && !calls.hasDecision()) return
    const current = () => active() && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const { signal, send } = makeSignal()
          const motifs = yield* contextEngine
            .prepareMotifs({ emit, signal, path, node, pre: scene.derived.at(path).context() })
            .pipe(Effect.onInterrupt(() => Effect.sync(() => void send({ kind: "stop" }))))
          // A quiet turn adds nothing to the branch. Rerecord already invalidated the machine's previous outputs.
          if (!motifs.length || !current()) return
          const change = scene.amend(nodeId, (cur) => ({ node: { ...cur, motifs }, fold: false }), emit)!
          yield* emit({ kind: "change", ...change })
        }),
      (left) => {
        if (left.length && current()) story.file(nodeId, left)
      },
    )
  }
  return { prepareMotifs }
}
