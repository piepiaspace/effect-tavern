// Keeping what slides out of the window, in the background (context-engine/dream.ts). Two jobs, one node each:
//  - handoff: once the active window passes its prewarm mark, a prose handoff of that window for the swap ahead. It is
//    kept whether or not the story dreams: the window swaps either way.
//  - dream: the branch's notes from the turns since the last dream, once enough has happened or the player asks. A story
//    or card that does not dream starts none on its own.
// Both ask direct's model with the standing context and their own reference. A one-shot request writes no cache
// (`cache: "off"`); a dream's sandbox loop reuses its prefix across steps and writes a short one (post-turn.ts).
// Neither is ended by a turn's Stop: only by its fiber's interruption (server turn.ts), which forgets that it was tried.
import { modelError } from "@effect-tavern/provider"
import { Effect } from "effect"
import { effectiveDreaming } from "../../card.ts"
import {
  DREAM_AFTER_TOKENS,
  freshTokens,
  freshTurns,
  HandoffOutput,
  handoffReference,
  hasTurnText,
  newestTurns,
  planDream,
} from "../../context-engine/dream.ts"
import type { createContextEngine } from "../../context-engine/index.ts"
import { mergeNoteOps } from "../../context-engine/notes.ts"
import { HANDOFF } from "../../context-engine/prompts.ts"
import { handoffBefore, stickyStartIndex } from "../../history.ts"
import type { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import type { Events, Turn } from "../../session.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import { unsignalled } from "../signal.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import { sameScene, settled } from "./background.ts"

export const dreamerFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ReturnType<typeof createContextEngine>,
  storyDreaming?: () => boolean | null | undefined,
  cardDreaming?: () => boolean | undefined,
) => {
  /** Whether the story dreams on its own: its own switch, else its live card's, else it does. */
  const dreams = () => effectiveDreaming(storyDreaming?.(), cardDreaming ? cardDreaming() : scene.card.memory?.dreaming)
  const unchanged = (base: NodeId, path: readonly Turn[]) => () =>
    story.held.log.nodes.has(base) && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))

  /** The handoff at `base`, or none when its window is short of the prewarm mark, already covered, or tried here. */
  const prepareHandoff = (base: NodeId): Events | undefined => {
    const path = story.chain(base)
    const node = path.at(-1)!
    if (!settled(node) || story.handed.has(base)) return
    const here = scene.derived.at(path)
    if (!here.needsPrewarm()) return
    const current = unchanged(base, path)
    story.handed.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          // the window as it stands before the swap, after the handoff that already covers what came before it
          const win = here.window()
          const start = stickyStartIndex(win.turns)
          const prior = handoffBefore(win.turns, start)?.text
          const turns = newestTurns(win.turns.slice(start).filter(hasTurnText))
          const messages = calls.ask(here.context(), node.input, {
            stage: "direct",
            sleep: "handoff",
            reference: handoffReference(turns, prior),
            task: HANDOFF,
          })
          const out = yield* calls.obj(emit, "direct", HandoffOutput, messages, { task: "handoff", cache: "off" })
          if (!current()) {
            story.handed.delete(base)
            return
          }
          const handoff = out.handoff.trim()
          if (!handoff) return yield* modelError(new Error("the handoff came back empty"))
          const change = scene.amend(base, (cur) => ({ node: { ...cur, handoff }, fold: false }), emit)!
          yield* emit({ kind: "change", ...change })
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => void story.handed.delete(base)))),
      (left) => {
        if (left.length && current()) story.file(base, left)
      },
    )
  }

  /** The dream at `base`, or none when little has happened since the last or the story does not dream. `asked`: the
   *  player wants it now, switch or not. It stands on `base` alone, so turns written under it meanwhile neither end it
   *  nor appear in it. */
  const prepareDream = (base: NodeId, asked = false): Events | undefined => {
    const path = story.chain(base)
    const node = path.at(-1)!
    const fresh = freshTurns(path)
    if (asked) {
      if (!fresh.length) throw new Rejected({ message: `node ${base}: no turn since its notes were last kept` })
    } else {
      if (!dreams() || !settled(node) || !fresh.length || story.tried.has(base)) return
      if (!node.boundary && freshTokens(fresh) < DREAM_AFTER_TOKENS) return
    }
    const current = unchanged(base, path)
    story.tried.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          const before = here.notes()
          const { out, read } = yield* contextEngine.runDream({
            emit,
            signal: unsignalled(),
            path,
            pre: here.context(),
            fresh: newestTurns(fresh),
            notes: before,
            state: here.state,
            derived: here.derived,
          })
          // switched off meanwhile (the story's switch ends it at once; a card's edit is read here)
          if (!current() || (!asked && !dreams())) {
            story.tried.delete(base)
            return
          }
          const at = story.chain(base)
          const { ops, bodies, refused } = planDream(at, { before, now: scene.derived.at(at).notes(), read }, out)
          if (refused.length && ops.length === 0)
            return yield* modelError(new Error(`no note could be kept: ${refused[0]}`))
          const change = scene.amend(
            base,
            (cur) => ({
              node: {
                ...cur,
                ...(ops.length && { noteOps: mergeNoteOps(cur.noteOps, ops) }),
                dreamt: true as const,
              },
              fold: false,
              bodies,
            }),
            emit,
          )!
          yield* emit({ kind: "change", ...change })
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => void story.tried.delete(base)))),
      (left) => {
        if (left.length && current()) story.file(base, left)
      },
    )
  }
  return { prepareDream, prepareHandoff }
}
