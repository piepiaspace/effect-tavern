// Keeping the branch's notes (context-engine/dream.ts) after a turn, in the background. Two ways to ask:
//  - warm: the next narrate request's own head and history, then the task. It is for an upstream that caches prefixes by
//    itself, where that prefix is already paid for, so nothing in it may differ: no tool, no response format.
//  - fresh: the standing context, the notes and only the turns since the last dream, on direct's model.
// Neither writes a cache (`cache: "off"`): the request ends where no later one goes on.
import { modelError, type Message, type Model } from "@effect-tavern/provider"
import { Effect } from "effect"
import {
  DREAM_AFTER_TOKENS,
  DreamOutput,
  dreamReference,
  freshTokens,
  freshTurns,
  hasTurnText,
  newestTurns,
  planDream,
} from "../../context-engine/dream.ts"
import type { StoryContextPort } from "../../context-engine/evidence.ts"
import { mergeNoteOps } from "../../context-engine/notes.ts"
import { DREAM, DREAM_HANDOFF } from "../../context-engine/prompts.ts"
import { handoffBefore, stickyStartIndex } from "../../history.ts"
import type { NodeId } from "../../ids.ts"
import { prepareNarrate } from "../../preview.ts"
import { Rejected } from "../../rejected.ts"
import type { Events, Turn } from "../../session.ts"
import { tokens } from "../../tokens.ts"
import { sameModel, type callsFor, type ModelServices } from "../calls.ts"
import { emitting } from "../events.ts"
import type { Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"

/** A cached token costs about a tenth of a fresh one: past ten times the fresh turns, the prefix costs more than they do. */
const WARM_RATIO = 10

/** The same turn as far as its scene goes: background notebook/motifs preparation (director.ts) and note edits
 *  may land alongside a dream on the same node, while prose/state/stage amendments invalidate an in-flight dream. */
const sameScene = (a: Turn | undefined, b: Turn) => {
  if (a === b || !a) return a === b
  const {
    notebook: _na,
    notebookEdited: _nea,
    motifs: _ma,
    noteOps: _oa,
    dreamt: _da,
    handoff: _ha,
    stageRevision: _sa,
    ...x
  } = a
  const {
    notebook: _nb,
    notebookEdited: _neb,
    motifs: _mb,
    noteOps: _ob,
    dreamt: _db,
    handoff: _hb,
    stageRevision: _sb,
    ...y
  } = b
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]) as Set<keyof typeof x>
  return [...keys].every((k) => x[k] === y[k])
}

export const dreamerFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  hat: ModelServices["hat"],
  evidence: StoryContextPort,
) => {
  /** The head and history a narration after `path` opens with, when asking on top of them is the cheaper way. Anthropic's
   *  cache is read only at a breakpoint, which `cache: "off"` takes away, so there the prefix would be paid in full. */
  const warmPrefix = (
    M: Model,
    path: readonly Turn[],
    fresh: readonly Turn[],
    aloneTokens: number,
  ): Message[] | undefined => {
    const worn = M.hat === undefined ? undefined : hat?.(M.hat)
    if (M.format === "anthropic" || M.cache === "off" || worn?.deliver === "tool") return undefined
    const here = scene.derived.at(path)
    const history = here.history()
    const shown = new Set(history.map((m) => m.nodeId))
    if (!fresh.every((t) => shown.has(t.id))) return undefined
    const prep = prepareNarrate({
      card: scene.card,
      resolvedTrace: scene.layerTrace(),
      hat: worn,
      wire: { format: M.format, prefill: M.prefill, reasoningBack: M.reasoningBack, cache: M.cache },
      state: here.context(),
      history,
      summarized: here.summary() !== undefined,
      told: [],
      input: { text: "" },
      events: here.post,
      packNames: scene.packNames(),
    })
    const prefix = prep.traces.flatMap((t) =>
      t.zone === "head" || t.zone === "history" ? [prep.messages[t.index]] : [],
    )
    const size = prefix.reduce(
      (n, m) => n + tokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
      0,
    )
    return size < WARM_RATIO * aloneTokens ? prefix : undefined
  }

  /** The dream at `base`, or none when little has happened since the last. `asked`: the player wants it now. It stands on
   *  `base` alone, so turns written under it meanwhile neither end it nor appear in it. */
  const prepareDream = (base: NodeId, asked = false): Events | undefined => {
    const path = story.chain(base)
    const node = path.at(-1)!
    const fresh = freshTurns(path)
    const prewarm = scene.derived.at(path).needsPrewarm()
    if (asked) {
      if (!fresh.length) throw new Rejected({ message: `node ${base}: no turn since its notes were last kept` })
    } else {
      if (node.end !== "end" || (node.stages?.record && node.stages.record.status !== "committed")) return
      if (!fresh.length) return
      const unkept = freshTurns(path, (t) => !!t.dreamt || story.tried.has(t.id))
      const triggerByPrewarm = prewarm && !story.tried.has(base)
      if (!triggerByPrewarm && (!unkept.length || (!node.boundary && freshTokens(unkept) < DREAM_AFTER_TOKENS))) return
    }
    const prompt = prewarm ? `${DREAM}${DREAM_HANDOFF}` : DREAM
    const current = () =>
      story.held.log.nodes.has(base) && path.every((t) => sameScene(story.held.log.nodes.get(t.id), t))
    story.tried.add(base)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const here = scene.derived.at(path)
          const before = here.notes()
          const win = here.window()
          const task = { task: "dream", cache: "off" } as const
          const reference = (turns: readonly Turn[], inTranscript: boolean, priorHandoff?: string) =>
            dreamReference(turns, before, evidence.readNoteBodies, inTranscript, priorHandoff)

          // When prewarming a handoff in `alone` mode, supply the pre-swap active window (non-empty turns, always
          // covering `fresh`) + its prior handoff so the prose handoff covers the whole epoch even after an earlier
          // 8K dream or when a swap is due on the next turn.
          const preSwapStart = stickyStartIndex(win.turns)
          const priorHandoff = prewarm ? handoffBefore(win.turns, preSwapStart)?.text : undefined
          const aloneScope = prewarm
            ? (() => {
                const freshIds = new Set(fresh.map((t) => t.id))
                const absStart = win.boundary + preSwapStart
                return path.filter((t, i) => freshIds.has(t.id) || (i >= absStart && hasTurnText(t)))
              })()
            : fresh
          const aloneTurns = newestTurns(aloneScope)
          const aloneTokens = freshTokens(aloneTurns) + (priorHandoff ? tokens(priorHandoff) : 0)

          const directModel = yield* calls.tryModel("direct", emit)
          const narrator = yield* calls.tryModel("narrate", emit, "direct")
          const sameRoute =
            directModel._tag === "Some" && narrator._tag === "Some" && sameModel(narrator.value, directModel.value)
          const prefix = sameRoute ? warmPrefix(narrator.value, path, fresh, aloneTokens) : undefined

          const alone = Effect.gen(function* () {
            const { blocks, open } = reference(aloneTurns, false, priorHandoff)
            const messages = calls.ask(here.context(), node.input, {
              stage: "direct",
              sleep: "dream",
              reference: blocks,
              task: prompt,
            })
            return {
              out: yield* calls.obj(emit, "direct", DreamOutput, messages, {
                ...task,
                ...(directModel._tag === "Some" && { resolved: directModel.value }),
              }),
              open,
            }
          })
          const onTop = (resolved: Model, prefix: readonly Message[]) =>
            Effect.gen(function* () {
              const { blocks, open } = reference(fresh, true)
              const messages = (): Message[] => [...prefix, { role: "user", content: [...blocks, prompt].join("\n\n") }]
              const out = yield* calls.obj(emit, "direct", DreamOutput, messages, {
                ...task,
                resolved,
                spoken: true,
              })
              return { out, open }
            })
          // a narrator that answers in prose anyway is asked the other way, once
          const asking =
            narrator._tag === "Some" && prefix
              ? onTop(narrator.value, prefix).pipe(Effect.catchTag("tavern/ModelError", () => alone))
              : alone
          const { out, open } = yield* asking
          if (!current()) {
            story.tried.delete(base)
            return
          }
          const at = story.chain(base)
          const { ops, bodies, refused } = planDream(at, { before, now: scene.derived.at(at).notes(), open }, out)
          const handoff = prewarm ? out.handoff?.trim() || undefined : undefined
          if (!handoff && refused.length && ops.length === 0)
            return yield* modelError(new Error(`no note could be kept: ${refused[0]}`))
          const markDreamt = !refused.length || ops.length > 0
          const change = scene.amend(
            base,
            (cur) => ({
              node: {
                ...cur,
                ...(ops.length && { noteOps: mergeNoteOps(cur.noteOps, ops) }),
                ...(handoff && { handoff }),
                ...(markDreamt && { dreamt: true as const }),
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
  return { prepareDream }
}
