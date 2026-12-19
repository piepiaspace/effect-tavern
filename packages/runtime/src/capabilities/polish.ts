// Polish: the narrator's prose revised where it trips the lexicon, echoes the last scenes, or (with a decision model)
// breaks a judge's or a guard's line. Code scans; adjacent hits in a paragraph merge into sentence-group `<target>`
// spans, one call rewrites them all, and the rewrite is spliced in. No hit asks nothing.
import { Effect, Schema } from "effect"
import {
  polishGateFilter,
  polishGateQuestions,
  polishParagraphQuestions,
  polishParagraphTargets,
  polishTailQuestions,
  polishTailTargets,
} from "../decision.ts"
import { polishEchoEnabled } from "../pipeline/motifs.ts"
import {
  Entry,
  FLOOR,
  guideOf,
  marked,
  mergeTargets,
  PolishConfig,
  PolishJudge,
  scan,
  scanEcho,
  selectTargets,
  splice,
  type Target,
} from "../polish.ts"
import { Layer, packPolish } from "../layer.ts"
import type { Hat } from "../fragment.ts"
import { door, ModelRouter, TraceSinkRef, type ModelFailure } from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"

export const PolishInput = Schema.Struct({
  prose: Schema.String,
  /** A writing pack: its lexicon joins `lexicon` (its entry takes the place of one with the same pattern), its polish
   *  config stands where `polish` is absent with its judges' names filled from its own, and its names are never an
   *  echo, as a story's layer merges them (layer.ts `packPolish`). */
  pack: Schema.optionalKey(Layer),
  lexicon: Schema.optionalKey(Schema.Array(Entry)),
  polish: Schema.optionalKey(PolishConfig),
  /** The card's guard lines, names filled: each is judged per paragraph when a decision model is bound. */
  guard: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The prose of the last scenes before this one (at most five are read), for the cross-scene echo scan. */
  recentProse: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Proper names an echo never counts: characters, entry titles. */
  echoWhitelist: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Imagery the recent scenes kept reaching for (a story's motifs): judged and named to the rewrite. */
  avoidMotifs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The standing context the rewrite reads. */
  standingContext: Schema.optionalKey(OffstageContext),
})
export type PolishInput = typeof PolishInput.Type

export const PolishOutput = Schema.Struct({
  prose: Schema.String,
  changed: Schema.Boolean,
  /** The prose as it came in, present exactly when a rewrite was spliced into it. */
  rawProse: Schema.optionalKey(Schema.String),
  /** The model requests the polish sent, decision passes included; 0 when nothing hit. */
  callsMade: Schema.Number,
})
export type PolishOutput = typeof PolishOutput.Type

/** What code finds before any model is asked: the lexicon's and the echo scan's hits, and the judges a decision model
 *  would weigh. `idle`: nothing to ask, the prose stands. */
export interface PolishPlan {
  readonly zeroTargets: readonly Target[]
  readonly cappedTargets: readonly Target[]
  readonly echoTargets: readonly Target[]
  readonly judges: readonly PolishJudge[]
  readonly motifs: readonly string[] | undefined
  readonly idle: boolean
}

/** The plan for `input`, where `hasDecision` says whether a decision model is bound (a motif judge needs one). */
export const planPolish = (input: PolishInput, hasDecision: boolean): PolishPlan => {
  const text = input.prose
  const names = input.pack?.names ?? {}
  const fromPack = input.pack && packPolish(input.lexicon ?? [], input.pack, names)
  const lexicon = fromPack?.lexicon ?? input.lexicon ?? []
  const config = input.polish ?? fromPack?.polish
  const reviewEcho = polishEchoEnabled(config?.echo, text.length)
  const motifs = reviewEcho ? input.avoidMotifs : undefined
  const zeroTargets = scan(
    text,
    lexicon.filter((e) => !e.max),
  )
  const cappedTargets = scan(
    text,
    lexicon.filter((e) => e.max !== undefined && e.max > 0),
  )
  // Cross-turn repetition (Echo): enabled by default unless explicitly set to false.
  const recent = reviewEcho ? (input.recentProse ?? []).slice(-5).filter(Boolean) : []
  const echoTargets = recent.length
    ? scanEcho(text, recent, { whitelist: [...(input.echoWhitelist ?? []), ...Object.values(names)] })
    : []
  const judges: PolishJudge[] = [
    ...(text.length >= FLOOR ? (config?.judges ?? []).filter((j) => j.enabled !== false && j.judge.trim()) : []),
    ...(motifs?.length && hasDecision
      ? [
          {
            id: "recent-motifs",
            label: "重复意象",
            judge: `这一段的旁白是否重复使用了最近几轮的下列意象或措辞？必要的情节照应不算重复。\n${motifs.join("\n")}`,
            scope: "paragraph" as const,
          },
        ]
      : []),
    ...(input.guard ?? [])
      .filter((rule) => rule.trim())
      .map((rule, i) => ({
        id: `guard-${i}`,
        label: rule,
        judge: `这一段是否直接违反以下设定？${rule}`,
        scope: "paragraph" as const,
      })),
  ]
  return {
    zeroTargets,
    cappedTargets,
    echoTargets,
    judges,
    motifs,
    idle: !zeroTargets.length && !cappedTargets.length && !echoTargets.length && !judges.length,
  }
}

/** The targets to rewrite among `found` (the lexicon's, the echo scan's, the judges'), merged into sentence groups. */
export const polishTargets = (input: PolishInput, found: readonly Target[]) =>
  selectTargets(mergeTargets(input.prose, found))

/** The targets code alone finds: what a caller with no decision model has rewritten. */
export const codeTargets = (input: PolishInput, plan: PolishPlan) =>
  polishTargets(input, [...plan.zeroTargets, ...plan.cappedTargets, ...plan.echoTargets])

/** The rewrite's document for `targets`: the guide to them, the motifs to avoid, and the prose with them marked. */
export const polishDocument = (
  input: PolishInput,
  plan: PolishPlan,
  targets: readonly Target[],
  hatOf: (id: string) => Hat | undefined,
) =>
  offstageFor(
    input.standingContext ?? {},
    hatOf,
  )({
    stage: "polish",
    guide: guideOf(targets),
    motifs: plan.motifs,
    prose: marked(input.prose, targets),
  })

/** Polish `input` (on `plan`, made by `planPolish` when not given). The lexicon's zero-tolerance hits are first
 *  checked for false positives on a native decision model; judges run on any decision model, two passes at once. */
export const executePolish = (
  input: PolishInput,
  given?: PolishPlan,
): Effect.Effect<PolishOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const plan = given ?? planPolish(input, router.hasDecision())
    const text = input.prose
    const unchanged: PolishOutput = { prose: text, changed: false, callsMade: 0 }
    if (plan.idle) return unchanged
    const sink = yield* TraceSinkRef
    let callsMade = 0
    const counted = {
      ...sink,
      emit: (e: Parameters<typeof sink.emit>[0]) => {
        if (e.kind === "call" && e.msgs.length) callsMade++
        return sink.emit(e)
      },
    }
    const work = Effect.gen(function* () {
      // The false-positive gate reads zero-tolerance lexicon hits only; frequency-capped rules stay.
      const zeroPass: Effect.Effect<readonly Target[], ModelFailure> = plan.zeroTargets.length
        ? (() => {
            const gq = polishGateQuestions({ prose: text, targets: plan.zeroTargets })
            return router
              .decide("polish", gq.state, gq.questions, (answers) => polishGateFilter(answers, plan.zeroTargets), {
                exposure: "slice",
              })
              .pipe(Effect.map((gated) => gated ?? plan.zeroTargets))
          })()
        : Effect.succeed(plan.zeroTargets)

      const tailJudges = plan.judges.filter((j) => j.scope === "tail")
      const tailPass: Effect.Effect<readonly Target[] | undefined, ModelFailure> = (() => {
        if (!tailJudges.length) return Effect.succeed(undefined)
        const tq = polishTailQuestions({ prose: text, judges: tailJudges })
        return tq.lastPara
          ? router.decide(
              "polish",
              tq.state,
              tq.questions,
              (answers) => polishTailTargets(answers, tailJudges, tq.lastPara),
              { semantic: true, onUnsettled: "skip", exposure: "slice" },
            )
          : Effect.succeed(undefined)
      })()

      const paraJudges = plan.judges.filter((j) => j.scope !== "tail")
      const paraPass: Effect.Effect<readonly Target[] | undefined, ModelFailure> = (() => {
        if (!paraJudges.length) return Effect.succeed(undefined)
        const pq = polishParagraphQuestions({ prose: text, judges: paraJudges })
        return pq.paras.length
          ? router.decide(
              "polish",
              pq.state,
              pq.questions,
              (answers) => polishParagraphTargets(answers, paraJudges, pq.paras),
              { semantic: true, onUnsettled: "skip", exposure: "full" },
            )
          : Effect.succeed(undefined)
      })()

      const [keptZero, tailRes, paraRes] = yield* Effect.all([zeroPass, tailPass, paraPass], { concurrency: 3 })
      const targets = polishTargets(input, [
        ...keptZero,
        ...plan.cappedTargets,
        ...plan.echoTargets,
        ...(tailRes ?? []),
        ...(paraRes ?? []),
      ])
      if (!targets.length) return unchanged
      const out = yield* router.object(
        "polish",
        Schema.Struct(Object.fromEntries(targets.map((x) => [x.id, Schema.String] as const))),
        polishDocument(input, plan, targets, router.hat),
      )
      const prose = splice(text, targets, out)
      return { prose, changed: prose !== text, rawProse: text, callsMade: 0 }
    })
    const result = yield* Effect.provideService(work, TraceSinkRef, counted)
    return { ...result, callsMade }
  })

export const polishDoor = /* @__PURE__ */ door({
  name: "polish",
  about: "prose revised where it trips the lexicon, echoes the last scenes or breaks a guard",
  input: PolishInput,
  output: PolishOutput,
  run: executePolish,
})
