// Keeping what slides out of the window, in the background (context-engine/dream.ts). Two jobs, one node each:
//  - handoff: once the window's tail past its last handoff passes the prewarm mark, a prose handoff of the branch up to
//    the node, for the cut ahead to rest on (projection.ts `resolveDeterministicWindow`). It is kept whether or not the
//    story dreams: the window is cut either way.
//  - dream: the branch's notes from the turns since the last dream, once enough has happened or the player asks. A plan
//    whose `dream` is closed there starts none on its own.
// Both are offstage calls: a plan whose `offstage` is closed at the node starts neither (run.ts `planAt`).
// Both ask direct's model with the standing context and their own reference, outside any turn: a request of theirs is
// a one-shot and writes no cache (provider cache.ts), a dream's sandbox loop a burst (sandbox-session.ts).
// Neither is ended by a turn's Stop: only by its fiber's interruption (story-turn.ts), which forgets that it was tried.
import { modelError } from "@effect-tavern/provider"
import { Effect } from "effect"
import { DREAM_AFTER_TOKENS, freshTokens, freshTurns, oldestTurns, planDream } from "../../context-engine/dream.ts"
import type { createContextEngine } from "../../context-engine/index.ts"
import { mergeNoteOps } from "../../context-engine/notes.ts"
import { compactHandoff } from "../../capabilities/handoff.ts"
import { transcriptOf } from "../../capabilities/transcript.ts"
import { staged } from "../../fragment.ts"
import type { NodeId } from "../../ids.ts"
import type { ExecutionPlan } from "../../plan.ts"
import { epoch } from "../../projection.ts"
import { Rejected } from "../../rejected.ts"
import type { Events, Turn } from "../../session.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { unsignalled } from "../signal.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import { sameScene, standsFor } from "./background.ts"

const RETRY_AFTER_TOKENS = 8_000

export const dreamerFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ReturnType<typeof createContextEngine>,
  /** The plan at a node (run.ts `planAt`): its `offstage` opens the handoff, its `dream` the story's own dreams. */
  planAt: (id: NodeId) => ExecutionPlan["stages"],
) => {
  /** Whether the story dreams after `base`: the plan there opens `dream` (a closed offstage closes it too). Every
   *  dream switch goes by this one reading of the stage policy: a dream's start, its commit, and one in flight that a
   *  policy closed since (story-turn.ts `policyChanged`). */
  const dreams = (base: NodeId) => planAt(base).dream
  const unchanged = (base: NodeId, path: readonly Turn[]) => () =>
    story.held.log.nodes.has(base) && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))

  /** The handoff at `base`, or none when the window's tail past its last handoff is short of the prewarm mark, or it was
   *  tried here. */
  const prepareHandoff = (base: NodeId): Events | undefined => {
    const path = story.chain(base)
    const node = path.at(-1)!
    if (!standsFor.transcript(node) || story.handed.has(base) || !planAt(base).offstage) return
    const here = scene.derived.at(path)
    if (!here.needsPrewarm()) return
    const current = unchanged(base, path)
    story.handed.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          // the branch since its last handoff, read on from that one, so the cut that rests on this one has no gap
          const turns = epoch(path)
          const last = turns.findLastIndex((t) => t.handoff?.trim())
          const prior = last >= 0 ? turns[last].handoff : undefined
          const context = here.context()
          const { handoff } = yield* compactHandoff({
            turns: turns.slice(last + 1).map(transcriptOf),
            ...(prior !== undefined && { priorHandoff: prior }),
            standingContext: {
              ...staged(scene.layer(), context),
              input: node.input,
              hasPlayerCharacter: scene.card.hasPlayerCharacter,
              names: scene.layer().names,
            },
          }).pipe(bound(calls, emit))
          if (!current()) {
            story.handed.delete(base)
            return
          }
          const change = scene.amend(base, (cur) => ({ node: { ...cur, handoff }, fold: false, quiet: true }), emit)!
          yield* emit({ kind: "change", ...change })
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => void story.handed.delete(base)))),
      (left) => {
        if (left.length && current()) story.file(base, left)
      },
    )
  }

  /** Triggered at base, but every read and write belongs to the last turn actually covered. */
  const prepareDream = (base: NodeId, asked = false): Events | undefined => {
    const branch = story.chain(base)
    const node = branch.at(-1)!
    const fresh = freshTurns(branch)
    if (asked) {
      if (!fresh.length) throw new Rejected({ message: `node ${base}: no turn since its notes were last kept` })
    } else {
      if (!dreams(base) || !standsFor.transcript(node) || !fresh.length || story.tried.has(base)) return
      if (!node.boundary) {
        if (freshTokens(fresh) < DREAM_AFTER_TOKENS) return
        const last = branch.findLastIndex((t) => !!t.dreamt || story.tried.has(t.id))
        if (last >= 0 && !branch[last].dreamt) {
          const since = branch.slice(last + 1)
          if (!since.some((t) => t.boundary) && freshTokens(since) < RETRY_AFTER_TOKENS) return
        }
      }
    }
    const slice = oldestTurns(fresh)
    const anchor = slice.at(-1)!.id
    const path = branch.slice(0, branch.findIndex((t) => t.id === anchor) + 1)
    const current = unchanged(anchor, path)
    if (!asked) story.tried.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          const before = here.notes()
          const { out, read } = yield* contextEngine
            .runDream({
              path,
              pre: here.context(),
              fresh: slice,
              notes: before,
              state: here.state,
              derived: here.derived,
            })
            .pipe(bound(calls, emit, unsignalled()))
          // switched off meanwhile (the story's switch ends it at once; a card's edit is read here)
          if (!current() || (!asked && !dreams(anchor))) {
            if (!asked) story.tried.delete(base)
            return
          }
          const at = story.chain(anchor)
          const { ops, bodies, refused } = planDream(at, { before, now: scene.derived.at(at).notes(), read }, out)
          if (refused.length && ops.length === 0)
            return yield* modelError(new Error(`no note could be kept: ${refused[0]}`))
          const change = scene.amend(
            anchor,
            (cur) => ({
              node: {
                ...cur,
                ...(ops.length && { noteOps: mergeNoteOps(cur.noteOps, ops) }),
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
  return { dreams, prepareDream, prepareHandoff }
}
