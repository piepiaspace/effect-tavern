// Keeping what slides out of the window, in the background (context-engine/dream.ts). Two jobs, one node each:
//  - handoff: once the active window passes its prewarm mark, a prose handoff of that window for the swap ahead. It is
//    kept whether or not the story dreams: the window swaps either way.
//  - dream: the branch's notes from the turns since the last dream, once enough has happened or the player asks. A story
//    or card that does not dream starts none on its own.
// Both ask direct's model with the standing context and their own reference; neither writes a cache (`cache: "off"`).
import { modelError } from "@effect-tavern/provider"
import { Effect } from "effect"
import {
  DREAM_AFTER_TOKENS,
  DreamOutput,
  dreamReference,
  freshTokens,
  freshTurns,
  HandoffOutput,
  handoffReference,
  hasTurnText,
  newestTurns,
  planDream,
} from "../../context-engine/dream.ts"
import type { StoryContextPort } from "../../context-engine/evidence.ts"
import { mergeNoteOps } from "../../context-engine/notes.ts"
import { DREAM, HANDOFF } from "../../context-engine/prompts.ts"
import { handoffBefore, stickyStartIndex } from "../../history.ts"
import type { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import type { Events, Turn } from "../../session.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"

/** The same turn as far as its scene goes: background motifs preparation (motifs.ts), note edits and the other keeping
 *  job may land alongside on the same node, while prose/state/stage amendments invalidate an in-flight one. */
const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const { motifs: _ma, noteOps: _oa, dreamt: _da, handoff: _ha, stageRevision: _sa, ...x } = a
  const { motifs: _mb, noteOps: _ob, dreamt: _db, handoff: _hb, stageRevision: _sb, ...y } = b
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]) as Set<keyof typeof x>
  return [...keys].every((k) => x[k] === y[k])
}

/** A turn that ended and settled: what either job may stand on. */
const settled = (t: Turn) => t.end === "end" && (!t.stages?.record || t.stages.record.status === "committed")

export const dreamerFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  evidence: StoryContextPort,
  storyDreaming?: () => boolean | null | undefined,
) => {
  /** Whether the story dreams on its own: its own switch, else its card's, else it does. */
  const dreams = () => storyDreaming?.() ?? scene.card.memory?.dreaming ?? true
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
          const model = yield* calls.tryModel("direct", emit)
          const messages = calls.ask(here.context(), node.input, {
            stage: "direct",
            sleep: "handoff",
            reference: handoffReference(turns, prior),
            task: HANDOFF,
          })
          const out = yield* calls.obj(emit, "direct", HandoffOutput, messages, {
            task: "handoff",
            cache: "off",
            ...(model._tag === "Some" && { resolved: model.value }),
          })
          if (!current()) {
            story.handed.delete(base)
            return
          }
          const handoff = out.handoff.trim()
          if (!handoff) return yield* modelError(new Error("the handoff came back empty"))
          const change = scene.amend(base, (cur) => ({ node: { ...cur, handoff }, fold: false }), emit)!
          yield* emit({ kind: "change", ...change })
        }),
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
      if (!dreams() || !settled(node) || !fresh.length) return
      const unkept = freshTurns(path, (t) => !!t.dreamt || story.tried.has(t.id))
      if (!unkept.length || (!node.boundary && freshTokens(unkept) < DREAM_AFTER_TOKENS)) return
    }
    const current = unchanged(base, path)
    story.tried.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          const before = here.notes()
          const { blocks, open } = dreamReference(newestTurns(fresh), before, evidence.readNoteBodies)
          const model = yield* calls.tryModel("direct", emit)
          const messages = calls.ask(here.context(), node.input, {
            stage: "direct",
            sleep: "dream",
            reference: blocks,
            task: DREAM,
          })
          const out = yield* calls.obj(emit, "direct", DreamOutput, messages, {
            task: "dream",
            cache: "off",
            ...(model._tag === "Some" && { resolved: model.value }),
          })
          if (!current()) {
            story.tried.delete(base)
            return
          }
          const at = story.chain(base)
          const { ops, bodies, refused } = planDream(at, { before, now: scene.derived.at(at).notes(), open }, out)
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
        }),
      (left) => {
        if (left.length && current()) story.file(base, left)
      },
    )
  }
  return { prepareDream, prepareHandoff }
}
