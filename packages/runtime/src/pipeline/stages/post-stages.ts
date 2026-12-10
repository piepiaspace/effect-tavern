import { NodeId, ProductId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { NoModel, ConnectionError } from "@effect-tavern/provider/src/providers.ts"
import { ModelError } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { textOf as proseOf } from "../../journal.ts"
import { epoch } from "../../history.ts"
import { setStage, type StageRecord } from "../../stage-state.ts"
import { guard, type TurnSignal } from "../signal.ts"
import { polishedTo } from "../outcome.ts"
import {
  FLOOR,
  MAX_TARGETS,
  forEachNarrationSegment,
  guideOf,
  marked,
  mergeTargets,
  parseProse,
  scan,
  scanEcho,
  selectTargets,
  splice,
  type Target,
} from "../../polish.ts"
import {
  polishGateFilter,
  polishGateQuestions,
  polishParagraphQuestions,
  polishParagraphTargets,
  polishTailQuestions,
  polishTailTargets,
  theaterQuestions,
  theaterSkips,
} from "../../decision.ts"
import { holds } from "../../cond.ts"
import type { Product } from "../../product.ts"
import type { callsFor } from "../calls.ts"
import type { Emit } from "../events.ts"
import { failed, type Scene, type Reading } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import type { Turn, TurnError } from "../../session.ts"

/** When motifs are available, the editor can select additional sentences outside the already targeted spans.
 *  Quoted dialogue is masked by the same parser as the lexicon. Only a returned candidate can change the prose. */
const motifCandidates = (text: string, targets: readonly Target[]): Target[] => {
  if (targets.length >= MAX_TARGETS) return []
  const { spans, masked } = parseProse(text)
  const candidates: Target[] = []
  for (const [start, end] of spans) {
    if (targets.some((t) => t.start < end && start < t.end)) continue
    forEachNarrationSegment(masked, start, end, undefined, (begin, end) => {
      const raw = text.slice(begin, end)
      const part = raw.trim()
      if (!/[\p{L}\p{N}]/u.test(part)) return
      const from = begin + raw.indexOf(part)
      candidates.push({
        id: `candidate-${candidates.length + 1}`,
        start: from,
        end: from + part.length,
        hits: [],
        tags: [],
      })
    })
  }
  return candidates
}

export const postStagesFor = (scene: Scene, story: StoryLog, calls: ReturnType<typeof callsFor>) => {
  const { card, named, layer, products, sceneContext, theater, patch, concluded, saveProducts, mark } = scene
  const { turnOf, chain } = story
  const { ask, obj, decisionPass } = calls
  /** polish: code scans the prose as the narrator wrote it (`rawProse` when an earlier polish changed it) for the
   *  lexicon as it stands now, optional cross-turn echo, and optional semantic judges; adjacent hits in the same
   *  paragraph are merged into sentence-group `<target>` spans, sent in one call keyed by target id, and spliced in.
   *  The narrator's prose stays as `rawProse` when it changed. In a turn, no hit asks nothing and writes nothing; run
   *  again on a node (`again`), no hit gives the narrator's prose back, committed, with no call. */
  const polishStage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, reading: Reading, again = false) =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      const text = t.rawProse ?? proseOf(t.reply)
      const motifs = t.boundary || t.parent === null ? undefined : turnOf(t.parent).motifs
      const resolved = layer()
      const polished = (to: (cur: Turn) => string) =>
        patch(emit, nodeId, (cur) => setStage(polishedTo(cur, to(cur)), "polish", { status: "committed" }))

      const zeroRules = resolved.lexicon.filter((e) => !e.max)
      const cappedRules = resolved.lexicon.filter((e) => e.max !== undefined && e.max > 0)
      const zeroTargets = scan(text, zeroRules)
      const cappedTargets = scan(text, cappedRules)

      // Cross-turn repetition (Echo) detector: enabled by default unless explicitly set to false.
      let echoTargets: Target[] = []
      if (resolved.polish?.echo !== false && text.length >= FLOOR) {
        const ancestors = (t.boundary ? [] : epoch(chain(t.parent)))
          .slice(-5)
          .map((n) => proseOf(n.reply))
          .filter(Boolean)
        if (ancestors.length) {
          const whitelist = [
            ...Object.values(resolved.names),
            ...resolved.entries.flatMap((e) => (e.title ? [e.title] : [])),
            ...resolved.standing.flatMap((s) => (s.label ? [s.label] : [])),
            ...card.lore.flatMap((e) => [
              ...(e.title ? [named(e.title)] : []),
              ...(e.sections ?? []).flatMap((s) => (s.title ? [named(s.title)] : [])),
            ]),
          ]
          echoTargets = scanEcho(text, ancestors, { whitelist })
        }
      }

      const activeJudges = [
        ...(text.length >= FLOOR
          ? (resolved.polish?.judges ?? []).filter((j) => j.enabled !== false && j.judge.trim())
          : []),
        ...card.guard
          .filter((rule) => rule.trim())
          .map((rule, i) => ({
            id: `guard-${i}`,
            label: named(rule),
            judge: `这一段是否直接违反以下设定？${named(rule)}`,
            scope: "paragraph" as const,
          })),
      ]

      // Pure zero-call fast path when nothing deterministic hit and no semantic judges are enabled.
      if (
        !motifs?.length &&
        !zeroTargets.length &&
        !cappedTargets.length &&
        !echoTargets.length &&
        !activeJudges.length
      ) {
        if (again) yield* polished((cur) => cur.rawProse ?? proseOf(cur.reply))
        return undefined
      }

      // Wrap all Decision passes and the final Polish LLM call inside one guard so Skip/Stop interrupt cleanly.
      const work = Effect.gen(function* () {
        let keptZero = zeroTargets
        // Native-only false-positive gate applies ONLY to zero-tolerance lexicon hits; frequency-capped rules stay.
        if (keptZero.length) {
          const gq = polishGateQuestions({ prose: text, targets: keptZero })
          const gated = yield* decisionPass(emit, "polish", gq.state, gq.questions, (answers) =>
            polishGateFilter(answers, keptZero),
          )
          if (gated !== undefined) keptZero = gated
        }

        const judgeTargets: Target[] = []
        if (activeJudges.length) {
          const tailJudges = activeJudges.filter((j) => j.scope === "tail")
          const paraJudges = activeJudges.filter((j) => j.scope !== "tail")
          const judgePasses: Effect.Effect<readonly Target[] | undefined, ModelError | NoModel | ConnectionError>[] = []
          if (tailJudges.length) {
            const tq = polishTailQuestions({ prose: text, judges: tailJudges })
            if (tq.lastPara) {
              judgePasses.push(
                decisionPass(
                  emit,
                  "polish",
                  tq.state,
                  tq.questions,
                  (answers) => polishTailTargets(answers, tailJudges, tq.lastPara),
                  { semantic: true },
                ),
              )
            }
          }
          if (paraJudges.length) {
            const pq = polishParagraphQuestions({ prose: text, judges: paraJudges })
            if (pq.paras.length) {
              judgePasses.push(
                decisionPass(
                  emit,
                  "polish",
                  pq.state,
                  pq.questions,
                  (answers) => polishParagraphTargets(answers, paraJudges, pq.paras),
                  { semantic: true },
                ),
              )
            }
          }
          if (judgePasses.length) {
            const results = yield* Effect.all(judgePasses, { concurrency: 2 })
            for (const got of results) if (got?.length) judgeTargets.push(...got)
          }
        }

        const targets = selectTargets(
          mergeTargets(text, [...keptZero, ...cappedTargets, ...echoTargets, ...judgeTargets]),
        )
        const candidates = motifs?.length ? motifCandidates(text, targets) : []
        if (!targets.length && !candidates.length) return undefined
        const byPosition = (a: Target, b: Target) => a.start - b.start
        const out = yield* obj(
          emit,
          "polish",
          Schema.Struct({
            ...Object.fromEntries(targets.map((x) => [x.id, Schema.String] as const)),
            ...Object.fromEntries(candidates.map((x) => [x.id, Schema.optionalKey(Schema.String)] as const)),
          }),
          ask(reading.pre, reading.input, {
            stage: "polish",
            guide: guideOf(targets),
            motifs,
            prose: marked(text, [...targets, ...candidates].sort(byPosition)),
          }),
        )
        const edits = candidates.filter(
          (c) => typeof out[c.id] === "string" && out[c.id] !== text.slice(c.start, c.end),
        )
        const selected = [...targets, ...edits.slice(0, MAX_TARGETS - targets.length)].sort(byPosition)
        if (!selected.length) return undefined
        return { targets: selected, out }
      })

      const g = yield* guard(signal, nodeId, "polish", work)
      const kind = yield* concluded(emit, nodeId, "polish", g, (res) => {
        if (res) return polished(() => splice(text, res.targets, res.out))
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
        ? theaterQuestions({
            scene: proseOf(scene.reply),
            input: scene.input,
            direction: scene.direction,
            products: judged,
          })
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
  return { polishStage, theaters, theatersAgain, theaterOutcome }
}
