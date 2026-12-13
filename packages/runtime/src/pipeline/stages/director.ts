import { Effect } from "effect"
import type { ContextEngine } from "../../context-engine/index.ts"
import { epoch } from "../../history.ts"
import type { NodeId } from "../../ids.ts"
import { prose } from "../../journal.ts"
import type { Events, Turn } from "../../session.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { buildSleepNotes, echoEnabled, resolveNotebook } from "../notebook.ts"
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

/** The same turn as far as its direction goes: the branch's notes are kept beside this work (dreamer.ts), on the same
 *  node, and neither waits for the other. */
const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const { noteOps: _a, dreamt: _b, handoff: _g, stageRevision: _e, ...x } = a
  const { noteOps: _c, dreamt: _d, handoff: _h, stageRevision: _f, ...y } = b
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]) as Set<keyof typeof x>
  return [...keys].every((k) => x[k] === y[k])
}

export const directorFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
) => {
  const spec = scene.card.director

  /** Nodes are immutable and replaced on amendment. Compare the captured branch, including the anchor's notebook,
   *  and the assembly immediately before the synchronous write, even if a provider returns after cancellation. */
  const prepareNotebook = (nodeId: NodeId, active: () => boolean): Events | undefined => {
    const path = story.chain(nodeId)
    const node = path.at(-1)!
    if (node.end !== "end" || (node.stages?.record && node.stages.record.status !== "committed")) return
    const review = recentSceneCount(epoch(path)) >= 3 && echoEnabled(scene.layer().polish?.echo)
    const direct = !!spec && !node.notebookEdited
    // Free chat can inherit a lexicon. A dormant rule alone never starts a model call.
    if (!direct && (!review || (node.rawProse === undefined && !calls.hasDecision()))) return
    const current = () => active() && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          const state = here.context()
          const inherited = direct ? resolveNotebook(path.slice(0, -1)) : undefined
          const { signal, send } = makeSignal()
          const notes = yield* contextEngine
            .prepareSleep({
              emit,
              signal,
              path,
              node,
              pre: state,
              resources: here.resources(),
              resident: here.resident(false),
              notes: here.notes(),
              inherited,
              direct,
              review,
            })
            .pipe(Effect.onInterrupt(() => Effect.sync(() => void send({ kind: "stop" }))))
          const changeSet = buildSleepNotes(notes, inherited, review)
          // A quiet turn adds nothing to the branch. Rerecord already invalidated the machine's previous outputs.
          if (!changeSet || !current()) return
          const change = scene.amend(nodeId, (cur) => ({ node: { ...cur, ...changeSet }, fold: false }), emit)!
          yield* emit({ kind: "change", ...change })
        }),
      (left) => {
        if (left.length && current()) story.file(nodeId, left)
      },
    )
  }
  return { prepareNotebook }
}
