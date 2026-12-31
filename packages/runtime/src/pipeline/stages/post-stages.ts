import type { FrozenStageState } from "../../plan.ts"
import type { Schema } from "effect"
import { NodeId, ProductId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { modelError, ModelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Result, Semaphore } from "effect"
import { textOf } from "../../journal.ts"
import { executePolish, planPolish, type PolishInput } from "../../capabilities/polish.ts"
import { standingContextOf } from "../../capabilities/prompt.ts"
import { judgeTheaters } from "../../capabilities/theater.ts"
import { transcriptEpoch } from "../../epoch.ts"
import { recentScenes } from "../../context-engine/shared.ts"
import { setStage, type StageRecord } from "../../stage-state.ts"
import { guard, type TurnSignal } from "../signal.ts"
import { polishedTo } from "../outcome.ts"
import { holds } from "../../cond.ts"
import { isAutoTheater, theaterInputPhase, type Theater, type TheaterInputPhase } from "../../theater.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import type { Emit } from "../events.ts"
import { failed } from "../../stage-state.ts"
import { readScene, type Scene, type Reading, type TheaterWork } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import type { Turn, TurnError } from "../../session.ts"

export const postStagesFor = (scene: Scene, story: StoryLog, calls: ReturnType<typeof callsFor>) => {
  const {
    card,
    named,
    layer,
    theaters: listTheaters,
    established,
    theaterWork,
    theater,
    patch,
    concluded,
    saveTheaters,
    mark,
  } = scene
  const { turnOf, chain } = story
  /** polish (capabilities/polish.ts) on the prose as the narrator wrote it, whatever an earlier polish made of it, with
   *  the lexicon as it stands now, the branch's last scenes for the echo scan, and the card's guard. Its take is kept
   *  beside the narrator's (outcome.ts `polishedTo`). In a turn, no hit asks nothing and writes nothing; run again on a
   *  node (`again`), no hit shows the narrator's prose, committed, with no call. */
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
      const text = textOf(t.reply)
      const resolved = layer
      const input: PolishInput = {
        execution: execution === "agent" ? "agent" : "direct",
        ...(execution === "agent" && {
          view: scene.observation(chain(t.parent), reading.pre.state as Schema.Json, t),
        }),
        prose: text,
        lexicon: resolved.lexicon,
        ...(resolved.polish && { polish: resolved.polish }),
        guard: card.guard.filter((rule) => rule.trim()).map(named),
        // the echo scan is about the wording of prose: the last scenes with prose, never an interlude, and a run of
        // steps that wrote none does not push them out
        recentProse: recentScenes(transcriptEpoch(chain(t.parent), t.boundary)).map((s) => s.prose),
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
        standingContext: standingContextOf(resolved, reading.pre, reading.input),
      }
      const polished = (to: string) =>
        patch(emit, nodeId, (cur) => setStage(polishedTo(cur, to), "polish", { status: "committed" }))
      const plan = planPolish(input, calls.hasDecision())
      if (plan.idle) {
        if (again) yield* polished(text)
        return undefined
      }
      // Skip and Stop cut the decision passes and the rewrite alike.
      const work = Effect.suspend(() => {
        if (again) story.backoff.begin(nodeId)
        return executePolish(input, plan)
      }).pipe(bound(calls, emit, signal, { scene: { node: nodeId, path: chain(t.parent), asked: again } }))
      const g = yield* guard(signal, nodeId, "polish", work)
      const kind = yield* concluded(emit, nodeId, "polish", g, (res) => {
        if (res.rawProse !== undefined) return polished(res.prose)
        return again ? polished(text) : Effect.void
      })
      return kind === "stop" ? ("stop" as const) : undefined
    })

  /** Theaters of a node's scene (`list`: the automatic ones of a turn, or those a rerun asks again), on two tracks by
   *  their `inputPhase`: the `scene` ones start at once, the `postState` ones when `recorded` is through, on the node as
   *  it folds then; a Stop before that leaves them unasked. Each that answers is kept on the node as it lands. On the
   *  turn's own run (`gated`), those of a track with a `judge` whose `when` holds are asked first, together, of the
   *  decision model (#314): one it reads as clearly unrelated to the scene is skipped; anything else (a middle or clear
   *  yes, no decision model, a failed or blocked call) generates. */
  const theaters = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    list: readonly Theater[],
    scene: Turn,
    {
      execution,
      recorded,
      buffer = false, // keep what answers for one commit instead of saving each as it lands
      gated = false, // the turn's automatic run only: a rerun is the player's ask and is never judged
    }: {
      execution: FrozenStageState
      /** Done when the turn's record is, whatever came of it; absent on a node already settled. */
      recorded?: Effect.Effect<void>
      buffer?: boolean
      gated?: boolean
    },
  ) =>
    Effect.gen(function* () {
      const outputs: Record<string, unknown> = {}
      let ran = false
      const failedProducts: ProductId[] = []
      let failure: ModelError | NoModel | ConnectionError | undefined
      const est = established(scene)
      if (!est) return { ran, failedProducts, failure, theaters: outputs }
      const sem = Semaphore.makeUnsafe(4)
      const fail = (products: readonly Theater[], e: NonNullable<typeof failure>) =>
        Effect.sync(() => {
          failedProducts.push(...products.map((p) => p.id))
          failure ??= e
        })
      const write = (own: readonly Theater[], work: TheaterWork) => {
        const judged = gated ? own.filter((p) => p.judge && (!p.when || holds(p.when, work.context))) : []
        const judgedIds = new Set(judged.map((p) => p.id))
        const unjudged = judged.length ? own.filter((p) => !judgedIds.has(p.id)) : own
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
              Effect.catch((e) => fail([p], e)),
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
        return Effect.all([unjudgedBranch, judgedBranch], { concurrency: 2, discard: true })
      }
      const track = (phase: TheaterInputPhase) =>
        Effect.gen(function* () {
          const own = list.filter((p) => theaterInputPhase(p) === phase)
          if (!own.length) return
          if (phase === "postState" && recorded) {
            yield* recorded
            if (yield* signal.isStopped) return
          }
          const work = yield* Effect.result(readScene(nodeId, () => theaterWork(phase, nodeId)))
          yield* Result.isSuccess(work) ? write(own, work.success) : fail(own, modelError(work.failure))
        })
      yield* Effect.all([track("scene"), track("postState")], { concurrency: 2, discard: true })
      return { ran, failedProducts, failure, theaters: outputs }
    })
  /** The theaters' outcome on the node: the products that failed, or committed. */
  const theaterOutcome = (r: { failedProducts: readonly ProductId[]; failure?: TurnError | undefined }): StageRecord =>
    r.failure ? { ...failed(r.failure), failedProducts: [...r.failedProducts] } : { status: "committed" }
  /** The theaters run again on a node with no product named: those that failed there, and the automatic ones it
   *  lacks (enabled since, or whose `when` did not hold then). Every one answering commits the stage; a node whose
   *  theaters had committed stays as it was when one fails (what answered is kept), the failure the stream's. */
  const theatersAgain = (emit: Emit, signal: TurnSignal, nodeId: NodeId, execution: FrozenStageState) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      // a scene the card can no longer read refuses the run whole, before any of it is asked or written
      yield* readScene(nodeId, () => theaterWork("scene", nodeId))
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
        theaters(emit, signal, nodeId, list, t, { execution, buffer: was?.status === "committed" }),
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
