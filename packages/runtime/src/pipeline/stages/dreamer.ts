// Keeping the branch's notes, in the background (context-engine/dream.ts): a dream over the turns since the last one,
// once enough has happened, once the oldest of those turns has left the window the next turn reads (a small window
// outruns the token mark: what leaves it unkept is out of the narrator's sight and out of recall alike), or the player
// asks, on its node. The history outside the window is never folded or replaced:
// it stays in the log, the search index and the notes, and comes back word for word when the window grows. A dream is
// an offstage call: a plan whose `offstage` is closed at the node starts none, nor one whose `dream` is (run.ts
// `planAt`). It asks its own works' models with the standing context and its own reference, outside any turn: each request is
// a one-shot and writes no cache (provider cache.ts), its agent loop a burst (stage-execution.ts). It is not ended by
// a turn's Stop: only by its fiber's interruption (story-turn.ts), which forgets that it was tried.
import { Effect } from "effect"
import { DREAM_AFTER_TOKENS, freshTokens, freshTurns } from "../../context-engine/dream.ts"
import type { createContextEngine } from "../../context-engine/index.ts"
import { dreamWorks } from "../../context-engine/post-turn.ts"
import { mergeNoteOps } from "../../context-engine/notes.ts"
import { dreamOn, dreamSlice } from "../../capabilities/dream.ts"
import type { NodeId } from "../../ids.ts"
import type { ExecutionPlan } from "../../plan.ts"
import { memoryEpoch } from "../../epoch.ts"
import { Rejected } from "../../rejected.ts"
import type { Events, Turn } from "../../session.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { unsignalled } from "../signal.ts"
import type { Routes } from "../routes.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import { sameScene, standsFor } from "./background.ts"

const RETRY_AFTER_TOKENS = 8_000

export const dreamerFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ReturnType<typeof createContextEngine>,
  /** The plan at a node (run.ts `planAt`): its `dream` opens the story's own dreams. */
  planAt: (id: NodeId) => ExecutionPlan["stages"],
  /** The same for a dream the player asks for, open whatever the plan says (plans.ts `askedAt`). */
  askedAt: (id: NodeId, stage: "dream") => ExecutionPlan["stages"],
  routes: Routes,
) => {
  /** Whether the story dreams after `base`: the plan there opens `dream` (a closed offstage closes it too). Every
   *  dream switch goes by this one reading of the stage policy: a dream's start, its commit, and one in flight that a
   *  policy closed since (story-turn.ts `policyChanged`). */
  const dreams = (base: NodeId) => planAt(base).dream !== "off"
  const unchanged = (base: NodeId, path: readonly Turn[]) => () =>
    story.held.log.nodes.has(base) && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))

  /** Triggered at base, but every read and write belongs to the last turn actually covered (capabilities/dream.ts). */
  const prepareDream = (base: NodeId, asked = false): Events | undefined => {
    const branch = story.chain(base)
    const node = branch.at(-1)!
    const fresh = freshTurns(branch)
    if (asked) {
      if (!fresh.length) throw new Rejected({ message: `node ${base}: no turn since its notes were last kept` })
    } else {
      if (!dreams(base) || !standsFor.transcript(node) || !fresh.length || story.tried.has(base)) return
      // a chapter's close is dreamt at once; a reset leaves nothing behind it to keep
      if (node.boundary !== "chapter") {
        // or the window's cut (derived.ts `absolute`, where notes turn dormant: pre-turn.ts) has passed a fresh turn
        const exitedWindow = () => branch.indexOf(fresh[0]) < scene.derived.at(branch).window().absolute
        if (freshTokens(fresh) < DREAM_AFTER_TOKENS && !exitedWindow()) return
        const own = memoryEpoch(branch)
        const last = own.findLastIndex((t) => !!t.dreamt || story.tried.has(t.id))
        if (last >= 0 && !own[last].dreamt) {
          const since = own.slice(last + 1)
          if (!since.some((t) => t.boundary) && freshTokens(since) < RETRY_AFTER_TOKENS) return
        }
      }
    }
    const slice = dreamSlice(branch)!
    const { anchor, path } = slice
    // The story's own dream is not begun while a work it needs has no model: nothing was tried, so once there is one
    // the next turn dreams at once. The player's says what is missing.
    if (!asked) {
      const works = dreamWorks(planAt(base).dream === "agent", () =>
        contextEngine.notesFit(scene.derived.at(path).notes()),
      )
      if (!works.every((work) => routes.bound(work))) return
      story.tried.add(base)
    }
    const current = unchanged(anchor, path)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          // switched off meanwhile (the story's switch ends it at once; a card's edit is read here)
          const stands = () => current() && (asked || dreams(anchor))
          const kept = yield* dreamOn(
            contextEngine,
            slice,
            {
              // a plan's "agent" lets it loop; whether it does, the size of the notes says (post-turn.ts)
              ...((asked ? askedAt(base, "dream") : planAt(base)).dream !== "agent" && {
                execution: "direct" as const,
              }),
              pre: here.context(),
              state: here.state,
              derived: here.derived,
              notes: here.notes(),
            },
            { stands, now: () => scene.derived.at(story.chain(anchor)).notes() },
          ).pipe(bound(calls, emit, unsignalled()))
          if (!kept) {
            if (!asked) story.tried.delete(base)
            return
          }
          const { ops, bodies, chronicle } = kept
          const change = scene.amend(
            anchor,
            (cur) => ({
              node: {
                ...cur,
                ...(ops.length && { noteOps: mergeNoteOps(cur.noteOps, ops) }),
                ...(chronicle.length && { chronicle }),
                dreamt: true as const,
              },
              fold: false,
              bodies,
              quiet: true,
            }),
            emit,
          )!
          // Success resets the failure watermark, including follow-up slices on the same base.
          for (const turn of branch.slice(path.length - 1)) story.tried.delete(turn.id)
          yield* emit({ kind: "change", ...change })
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (!asked && !story.held.log.nodes.has(base)) story.tried.delete(base)
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (!asked) story.tried.delete(base)
            }),
          ),
        ),
      (left) => {
        if (left.length && current()) story.file(anchor, left)
      },
    )
  }
  return { dreams, prepareDream }
}
