import type { FrozenStageState } from "../../plan.ts"
import type { Schema } from "effect"
import { NodeId, ProductId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { ModelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Semaphore } from "effect"
import { textOf as proseOf } from "../../journal.ts"
import { executePolish, planPolish, type PolishInput } from "../../capabilities/polish.ts"
import { standingContextOf } from "../../capabilities/prompt.ts"
import { judgeTheaters } from "../../capabilities/theater.ts"
import { epoch } from "../../projection.ts"
import { recentScenes } from "../../context-engine/shared.ts"
import { setStage, type StageRecord } from "../../stage-state.ts"
import { guard, type TurnSignal } from "../signal.ts"
import { polishedTo } from "../outcome.ts"
import { holds } from "../../cond.ts"
import { isAutoTheater, type Theater } from "../../theater.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import type { Emit } from "../events.ts"
import { failed } from "../../stage-state.ts"
import type { Scene, Reading } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import type { Turn, TurnError } from "../../session.ts"

export const postStagesFor = (scene: Scene, story: StoryLog, calls: ReturnType<typeof callsFor>) => {
  const {
    card,
    named,
    layer,
    theaters: listTheaters,
    established,
    sceneContext,
    theater,
    patch,
    concluded,
    saveTheaters,
    mark,
  } = scene
  const { turnOf, chain } = story
  /** polish (capabilities/polish.ts) on the prose as the narrator wrote it (`rawProse` when an earlier polish changed
   *  it), with the lexicon as it stands now, the branch's last scenes for the echo scan, and the card's guard. The
   *  narrator's prose stays as `rawProse` when it changed. In a turn, no hit asks nothing and writes nothing; run again
   *  on a node (`again`), no hit gives the narrator's prose back, committed, with no call. */
  const polishStage = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    reading: Reading,
    execution: FrozenStageState,
    again = false,
  ) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      const text = t.rawProse ?? proseOf(t.reply)
      const resolved = layer
      const input: PolishInput = {
        ...(execution === "agent" && {
          execution,
          view: scene.observation(chain(t.parent), reading.pre.state as Schema.Json, t),
        }),
        prose: text,
        lexicon: resolved.lexicon,
        ...(resolved.polish && { polish: resolved.polish }),
        guard: card.guard.filter((rule) => rule.trim()).map(named),
        // the echo scan is about the wording of prose: the last scenes with prose, never an interlude, and a run of
        // steps that wrote none does not push them out
        recentProse: (t.boundary ? [] : recentScenes(epoch(chain(t.parent)))).map((s) => s.prose),
        echoWhitelist: [
          ...Object.values(resolved.names),
          ...resolved.entries.flatMap((e) => (e.title ? [e.title] : [])),
          ...resolved.standing.flatMap((s) => (s.label ? [s.label] : [])),
          ...card.lore.flatMap((e) => [
            ...(e.title ? [named(e.title)] : []),
            ...(e.sections ?? []).flatMap((s) => (s.title ? [named(s.title)] : [])),
          ]),
        ],
        ...(!t.boundary && t.parent !== null && turnOf(t.parent).motifs && { avoidMotifs: turnOf(t.parent).motifs }),
        standingContext: standingContextOf(resolved, card, reading.pre, reading.input),
      }
      const polished = (to: (cur: Turn) => string) =>
        patch(emit, nodeId, (cur) => setStage(polishedTo(cur, to(cur)), "polish", { status: "committed" }))
      const plan = planPolish(input, calls.hasDecision())
      if (plan.idle) {
        if (again) yield* polished((cur) => cur.rawProse ?? proseOf(cur.reply))
        return undefined
      }
      // Skip and Stop cut the decision passes and the rewrite alike.
      const work = Effect.suspend(() => {
        if (again) story.backoff.begin(nodeId)
        return executePolish(input, plan)
      }).pipe(bound(calls, emit, signal, { scene: { node: nodeId, path: chain(t.parent), asked: again } }))
      const g = yield* guard(signal, nodeId, "polish", work)
      const kind = yield* concluded(emit, nodeId, "polish", g, (res) => {
        if (res.rawProse !== undefined) return polished(() => res.prose)
        return again ? polished((cur) => cur.rawProse ?? proseOf(cur.reply)) : Effect.void
      })
      return kind === "stop" ? ("stop" as const) : undefined
    })

  /** Theaters of a node's scene, at once (`list`: the automatic ones of a turn, or those a rerun asks again): each
   *  that answers is kept on the node as it lands. On the turn's own run (`gated`), those with a `judge` whose `when` holds are asked first, together,
   *  of the decision model (#314): one it reads as clearly unrelated to the scene is skipped; anything else (a middle
   *  or clear yes, no decision model, a failed or blocked call) generates. */
  const theaters = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    list: readonly Theater[],
    work: Pick<ReturnType<typeof sceneContext>, "view" | "context">,
    scene: Turn,
    {
      execution,
      buffer = false, // keep what answers for one commit instead of saving each as it lands
      gated = false, // the turn's automatic run only: a rerun is the player's ask and is never judged
    }: { execution: FrozenStageState; buffer?: boolean; gated?: boolean },
  ) =>
    Effect.gen(function* () {
      const outputs: Record<string, unknown> = {}
      let ran = false
      const failedProducts: ProductId[] = []
      let failure: ModelError | NoModel | ConnectionError | undefined
      const est = established(scene)
      if (!est) return { ran, failedProducts, failure, theaters: outputs }
      const judged = gated ? list.filter((p) => p.judge && (!p.when || holds(p.when, work.context))) : []
      const judgedIds = new Set(judged.map((p) => p.id))
      const unjudged = judged.length ? list.filter((p) => !judgedIds.has(p.id)) : list
      const sem = Semaphore.makeUnsafe(4)
      const runOne = (p: Theater) =>
        sem.withPermit(
          theater(emit, signal, p, est, work, "auto", scene, execution).pipe(
            Effect.flatMap((got) => {
              if (!Object.keys(got).length) return Effect.void
              ran = true
              if (!buffer) return saveTheaters(emit, nodeId, got)
              Object.assign(outputs, got)
              return Effect.void
            }),
            Effect.catch((e) =>
              Effect.sync(() => {
                failedProducts.push(p.id)
                failure ??= e
              }),
            ),
          ),
        )
      const judgedBranch = judged.length
        ? sem
            .withPermit(
              judgeTheaters({ scene: est, products: judged }).pipe(
                bound(calls, emit, signal, { scene: { node: nodeId, path: chain(scene.parent) } }),
              ),
            )
            .pipe(
              Effect.flatMap(({ skip }) => {
                const keep = skip.length ? judged.filter((p) => !skip.includes(p.id)) : judged
                return Effect.forEach(keep, runOne, { concurrency: "unbounded", discard: true })
              }),
            )
        : Effect.void
      const unjudgedBranch = unjudged.length
        ? Effect.forEach(unjudged, runOne, { concurrency: "unbounded", discard: true })
        : Effect.void
      yield* Effect.all([unjudgedBranch, judgedBranch], { concurrency: 2, discard: true })
      return { ran, failedProducts, failure, theaters: outputs }
    })
  /** The theaters' outcome on the node: the products that failed, or committed. */
  const theaterOutcome = (r: { failedProducts: readonly ProductId[]; failure?: TurnError | undefined }): StageRecord =>
    r.failure ? { ...failed(r.failure), failedProducts: [...r.failedProducts] } : { status: "committed" }
  /** The theaters run again on a node with no product named: those that failed there, and the automatic ones it
   *  lacks (enabled since, or whose `when` did not hold then). Every one answering commits the stage; a node whose
   *  theaters had committed stays as it was when one fails (what answered is kept), the failure the stream's. */
  const theatersAgain = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    work: ReturnType<typeof sceneContext>,
    execution: FrozenStageState,
  ) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      const was = t.stages?.theater
      const list = listTheaters.filter(
        (p) => isAutoTheater(p) && (was?.failedProducts?.includes(p.id) || !(p.id in t.theaters)),
      )
      if (!list.length && was?.status !== "failed")
        return yield* new Rejected({ message: `node ${nodeId}: no theater to run again` })
      const g = yield* guard(
        signal,
        nodeId,
        "theater",
        theaters(emit, signal, nodeId, list, work, t, { execution, buffer: was?.status === "committed" }),
      )
      yield* concluded(emit, nodeId, "theater", g, (r) => {
        if (!r.ran && !r.failure)
          return was?.status === "failed"
            ? patch(emit, nodeId, (cur) => setStage(cur, "theater", undefined))
            : Effect.void
        if (was?.status !== "committed") return mark(emit, nodeId, "theater", theaterOutcome(r))
        if (r.failure) return Effect.fail(r.failure)
        return saveTheaters(emit, nodeId, r.theaters)
      })
    })
  return { polishStage, theaters, theatersAgain, theaterOutcome }
}
