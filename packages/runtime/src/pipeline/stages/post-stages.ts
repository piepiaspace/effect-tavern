import { NodeId, ProductId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { ModelError } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { textOf as proseOf } from "../../journal.ts"
import { setStage, type StageRecord } from "../../stage-state.ts"
import { guard, type TurnSignal } from "../signal.ts"
import { polishedTo } from "../outcome.ts"
import { checkBackground } from "../../layer.ts"
import { marked, scan, splice } from "../../polish.ts"
import { worldBlock } from "../../request.ts"
import { checkQuestions, checkVerdict, theaterQuestions, theaterSkips } from "../../decision.ts"
import { holds } from "../../cond.ts"
import type { Product } from "../../product.ts"
import type { callsFor } from "../calls.ts"
import type { Emit } from "../events.ts"
import { failed, type Scene, type Reading } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import type { Turn, TurnError } from "../../session.ts"

// An empty enum has no JSON-schema type (Anthropic rejects it, verified live), so a question with no options is not asked.
const Check = (open: readonly string[], rules: readonly string[]) => {
  const fired = { fired: Schema.Array(Schema.Literals(open)) }
  const violated = { violated: Schema.Array(Schema.Literals(rules)) }
  return open.length && rules.length
    ? Schema.Struct({ ...fired, ...violated })
    : open.length
      ? Schema.Struct(fired)
      : Schema.Struct(violated)
}
export const postStagesFor = (scene: Scene, story: StoryLog, calls: ReturnType<typeof callsFor>) => {
  const { layer, products, sceneContext, theater, patch, amended, concluded, saveProducts, mark } = scene
  const { turnOf } = story
  const { ask, obj, decisionPass } = calls
  type Verdict = { readonly fired: readonly string[]; readonly violated: readonly string[] }
  /** check, a pure verdict on the node's prose before polish (`rawProse` when polish changed it): the reveals it fired
   *  and the guard rules it broke, committed on the node; when what it fired changed, the turns after the node fold
   *  again before the commit. In a turn, nothing to judge (no guard lines, nothing open) asks nothing and writes
   *  nothing; run again on a node (`again`), it is an empty verdict, committed. Skipped or failed: no verdict. */
  const checkStage = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    { guard: rules, open, openIds, brief, pre, input }: Reading,
    again = false,
  ): Effect.Effect<"stop" | Verdict | undefined, TurnError> =>
    Effect.gen(function* () {
      const nothing = !rules.length && !open.length
      if (nothing && !again) return undefined
      const t = turnOf(nodeId)
      const text = t.rawProse ?? proseOf(t.reply)
      // The decision model first, when there is one (decision.ts): it settles check only when every answer is clear.
      // Anything else (a middle answer, no probability, a failed or blocked call) runs the LLM check, whose verdict
      // stands whole. Its call is on the trace.
      const judging = Effect.suspend((): Effect.Effect<Verdict, ModelError | NoModel | ConnectionError> => {
        if (nothing) return Effect.succeed({ fired: [], violated: [] })
        const { state, questions } = checkQuestions({
          world: worldBlock(checkBackground(layer(), pre)),
          draft: text,
          rules,
          open,
        })
        const fast = decisionPass(emit, "check", state, questions, (answers) => {
          const v = checkVerdict(answers, rules, openIds, brief.must)
          return {
            lines: [...Object.entries(v.p.rules), ...Object.entries(v.p.open)].map(([label, p]) => ({ label, p })),
            ...(v.pass && { value: { fired: v.fired, violated: [] as readonly string[] } }),
          }
        })
        const llm = obj(
          emit,
          "check",
          Check(openIds, rules),
          ask(pre, input, {
            stage: "check",
            rules,
            open: open.map(({ id, text }) => ({ id, text })),
            must: brief.must,
            prose: text,
          }),
        ).pipe(
          Effect.map((c) => {
            const r = c as { fired?: readonly string[]; violated?: readonly string[] }
            return { fired: r.fired ?? [], violated: r.violated ?? [] }
          }),
        )
        return fast.pipe(Effect.flatMap((c) => (c ? Effect.succeed(c) : llm)))
      })
      let verdict: Verdict | undefined
      const g = yield* guard(signal, nodeId, "check", judging)
      const kind = yield* concluded(emit, nodeId, "check", g, (c) => {
        verdict = c
        const fired = open.filter((d) => c.fired.includes(d.id)).map(({ id, layer }) => ({ id, layer }))
        return amended(emit, nodeId, (cur) => ({
          node: setStage({ ...cur, fired, violated: [...c.violated] }, "check", { status: "committed" }),
          fold: JSON.stringify(cur.fired) !== JSON.stringify(fired),
        }))
      })
      return kind === "stop" ? "stop" : verdict
    })

  /** polish: code scans the prose as the narrator wrote it (`rawProse` when an earlier polish changed it) for the
   *  lexicon as it stands now; hit sentences go to one call keyed by target id, and only the answers that differ from
   *  their sentence are spliced in. The narrator's prose stays as `rawProse` when it changed. In a turn, no hit asks
   *  nothing and writes nothing; run again on a node (`again`), no hit gives the narrator's prose back, committed, with
   *  no call. A failure leaves the prose as it was. */
  const polishStage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, reading: Reading, again = false) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      const text = t.rawProse ?? proseOf(t.reply)
      const targets = scan(text, layer().lexicon)
      const polished = (to: (cur: Turn) => string) =>
        patch(emit, nodeId, (cur) => setStage(polishedTo(cur, to(cur)), "polish", { status: "committed" }))
      if (!targets.length) {
        if (again) yield* polished((cur) => cur.rawProse ?? proseOf(cur.reply))
        return undefined
      }
      const g = yield* guard(
        signal,
        nodeId,
        "polish",
        obj(
          emit,
          "polish",
          Schema.Struct(Object.fromEntries(targets.map((t) => [t.id, Schema.String]))),
          ask(reading.pre, reading.input, {
            stage: "polish",
            hints: targets.flatMap((t) => (t.hints.length ? [`${t.id}: ${t.hints.join("; ")}`] : [])),
            prose: marked(text, targets),
          }),
        ),
      )
      const kind = yield* concluded(emit, nodeId, "polish", g, (out) => polished(() => splice(text, targets, out)))
      return kind === "stop" ? ("stop" as const) : undefined
    })

  /** Theaters of a node's scene, at once (`list`: the automatic ones of a turn, or those a rerun asks again): each
   *  that answers is kept on the node as it lands. On the turn's own run (`gated`), those with a `judge` whose `when` holds are asked first, together,
   *  of the decision model (#314): one it reads as clearly unrelated to the scene is skipped; anything else (a middle
   *  or clear yes, no decision model, a failed or blocked call) generates. */
  const theaters = (
    emit: Emit,
    nodeId: NodeId,
    list: readonly Product[],
    work: Pick<ReturnType<typeof sceneContext>, "view" | "context">,
    scene: Turn,
    {
      buffer = false, // keep what answers for one commit instead of saving each as it lands
      gated = false, // the turn's automatic run only: a rerun is the player's ask and is never judged
    }: { buffer?: boolean; gated?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const products: Record<string, unknown> = {}
      let ran = false
      const failedProducts: ProductId[] = []
      let failure: ModelError | NoModel | ConnectionError | undefined
      const judged = gated ? list.filter((p) => p.judge && (!p.when || holds(p.when, work.context))) : []
      const q = judged.length
        ? theaterQuestions({ scene: proseOf(scene.reply), input: scene.input, products: judged })
        : undefined
      const skip = q
        ? yield* decisionPass(
            emit,
            "record",
            q.state,
            q.questions,
            (answers) => {
              const r = theaterSkips(answers, judged)
              return { lines: r.lines, value: r.skip }
            },
            { semantic: true },
          )
        : undefined
      yield* Effect.forEach(
        skip?.length ? list.filter((p) => !skip.includes(p.id)) : list,
        (p) =>
          theater(emit, p, scene, work, "auto").pipe(
            Effect.flatMap((got) => {
              if (!Object.keys(got).length) return Effect.void
              ran = true
              if (!buffer) return saveProducts(emit, nodeId, got)
              Object.assign(products, got)
              return Effect.void
            }),
            Effect.catch((e) =>
              Effect.sync(() => {
                failedProducts.push(p.id)
                failure ??= e
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      )
      return { ran, failedProducts, failure, products }
    })
  /** The theaters' outcome on the node: the products that failed, or committed. */
  const theaterOutcome = (r: { failedProducts: readonly ProductId[]; failure?: TurnError | undefined }): StageRecord =>
    r.failure ? { ...failed(r.failure), failedProducts: [...r.failedProducts] } : { status: "committed" }
  /** The theaters run again on a node with no product named: those that failed there, and the automatic ones it
   *  lacks (enabled since, or whose `when` did not hold then). Every one answering commits the stage; a node whose
   *  theaters had committed stays as it was when one fails (what answered is kept), the failure the stream's. */
  const theatersAgain = (emit: Emit, signal: TurnSignal, nodeId: NodeId, work: ReturnType<typeof sceneContext>) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      const was = t.stages?.theater
      const list = products().filter(
        (p) =>
          p.role === "theater" &&
          p.on &&
          p.trigger !== "demand" &&
          (was?.failedProducts?.includes(p.id) || !(p.id in t.products)),
      )
      if (!list.length && was?.status !== "failed")
        return yield* new Rejected({ message: `node ${nodeId}: no theater to run again` })
      const g = yield* guard(
        signal,
        nodeId,
        "theater",
        theaters(emit, nodeId, list, work, t, { buffer: was?.status === "committed" }),
      )
      yield* concluded(emit, nodeId, "theater", g, (r) => {
        if (!r.ran && !r.failure)
          return was?.status === "failed"
            ? patch(emit, nodeId, (cur) => setStage(cur, "theater", undefined))
            : Effect.void
        if (was?.status !== "committed") return mark(emit, nodeId, "theater", theaterOutcome(r))
        if (r.failure) return Effect.fail(r.failure)
        return saveProducts(emit, nodeId, r.products)
      })
    })
  return { checkStage, polishStage, theaters, theatersAgain, theaterOutcome }
}
