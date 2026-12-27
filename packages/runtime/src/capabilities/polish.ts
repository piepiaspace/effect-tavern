import { storyInvocation } from "../story-agents.ts"
import { stageTools } from "../stage-tools/index.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import { observationFields, observeInput } from "./observation.ts"
import { runCommittedAgentStage } from "../stage-execution.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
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
  ECHO_MIN_TURNS,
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
import { ModelRouter, TraceSinkRef, type ModelFailure } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"

export const PolishInput = Schema.Struct({
  ...observationFields,
  prose: Schema.String,
  /** Shortest prose worth a polish pass (`FLOOR` = 200 characters when absent; 0 polishes any length). Story `guard`
   *  rules still run whenever a decision model is bound. */
  minLength: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** A writing pack: its lexicon joins `lexicon` (its entry takes the place of one with the same pattern), its polish
   *  config stands where `polish` is absent with its judges' names filled from its own, and its names are never an
   *  echo, as a story's layer merges them (layer.ts `packPolish`). */
  pack: Schema.optionalKey(Layer),
  lexicon: Schema.optionalKey(Schema.Array(Entry)),
  polish: Schema.optionalKey(PolishConfig),
  /** The card's guard lines, names filled: each is judged per paragraph when a decision model is bound. */
  guard: Schema.optionalKey(Schema.Array(Schema.String)),
  recentProse: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: `Previous scenes' prose, oldest first. Echo needs at least ${ECHO_MIN_TURNS} nonempty scenes in the last five.`,
    }),
  ),
  /** Proper names an echo never counts: characters, entry titles. */
  echoWhitelist: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Imagery the recent scenes kept reaching for (a story's motifs): judged and named to the rewrite. */
  avoidMotifs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The standing context the rewrite reads. */
  standingContext: Schema.optionalKey(OffstageContext),
})
export type PolishInput = typeof PolishInput.Type & { readonly view?: StageView }

export const PolishOutput = /* @__PURE__ */ (() =>
  Schema.Struct({
    prose: Schema.String,
    changed: Schema.Boolean,
    /** The prose as it came in, present exactly when a rewrite was spliced into it. */
    rawProse: Schema.optionalKey(Schema.String),
    /** The model requests the polish sent, decision passes included; 0 when nothing hit. */
    callsMade: Schema.Number,
  }))()
export type PolishOutput = typeof PolishOutput.Type

/** What code finds before any model is asked: the lexicon's and the echo scan's hits, and the judges a decision model
 *  would weigh. `idle`: nothing to ask, the prose stands. */
export interface PolishPlan {
  readonly floor: number
  /** Recent scenes offered to the echo scan, absent when the scan is off. */
  readonly echoScenes: number | undefined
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
  const floor = input.minLength ?? FLOOR
  const names = input.pack?.names ?? {}
  const fromPack = input.pack && packPolish(input.lexicon ?? [], input.pack, names)
  const lexicon = fromPack?.lexicon ?? input.lexicon ?? []
  const config = input.polish ?? fromPack?.polish
  const reviewEcho = polishEchoEnabled(config?.echo, text.length, floor)
  const motifs = reviewEcho ? input.avoidMotifs : undefined
  const zeroTargets = scan(
    text,
    lexicon.filter((e) => !e.max),
    floor,
  )
  const cappedTargets = scan(
    text,
    lexicon.filter((e) => e.max !== undefined && e.max > 0),
    floor,
  )
  // Cross-turn repetition (Echo): enabled by default unless explicitly set to false.
  const recent = reviewEcho ? (input.recentProse ?? []).slice(-5).filter(Boolean) : []
  const echoTargets = recent.length
    ? scanEcho(text, recent, { floor, whitelist: [...(input.echoWhitelist ?? []), ...Object.values(names)] })
    : []
  const judges: PolishJudge[] = [
    ...(text.length >= floor ? (config?.judges ?? []).filter((j) => j.enabled !== false && j.judge.trim()) : []),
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
    floor,
    echoScenes: reviewEcho ? recent.length : undefined,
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
    agent: input.execution === "agent",
    guide: guideOf(targets),
    motifs: plan.motifs,
    prose: marked(input.prose, targets),
  })

let cachedPolishScanInput: Schema.Struct<{ readonly text: typeof Schema.String }> | undefined
const getPolishScanInput = () => (cachedPolishScanInput ??= Schema.Struct({ text: Schema.String }))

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
      const decide = <V>(
        q: { state: string; questions: Parameters<typeof router.decide>[2] },
        read: Parameters<typeof router.decide<V>>[3],
        exposure: "slice" | "full",
      ) =>
        router.decide("polish", q.state, q.questions, read, {
          onUnsettled: "skip",
          exposure,
        })

      // The false-positive gate reads zero-tolerance lexicon hits only; frequency-capped rules stay.
      const gq = plan.zeroTargets.length ? polishGateQuestions({ prose: text, targets: plan.zeroTargets }) : undefined
      const zeroPass = gq
        ? decide(gq, (a) => polishGateFilter(a, plan.zeroTargets), "slice").pipe(
            Effect.map((g) => g ?? plan.zeroTargets),
          )
        : Effect.succeed(plan.zeroTargets)

      const tailJudges = plan.judges.filter((j) => j.scope === "tail")
      const tq = tailJudges.length ? polishTailQuestions({ prose: text, judges: tailJudges }) : undefined
      const lastPara = tq?.lastPara
      const tailPass =
        tq && lastPara
          ? decide(tq, (a) => polishTailTargets(a, tailJudges, lastPara), "slice")
          : Effect.succeed(undefined)

      const paraJudges = plan.judges.filter((j) => j.scope !== "tail")
      const pq = paraJudges.length ? polishParagraphQuestions({ prose: text, judges: paraJudges }) : undefined
      const paraPass = pq?.paras.length
        ? decide(pq, (a) => polishParagraphTargets(a, paraJudges, pq.paras), "full")
        : Effect.succeed(undefined)

      const [keptZero, tailRes, paraRes] = yield* Effect.all([zeroPass, tailPass, paraPass], { concurrency: 3 })
      const targets = polishTargets(input, [
        ...keptZero,
        ...plan.cappedTargets,
        ...plan.echoTargets,
        ...(tailRes ?? []),
        ...(paraRes ?? []),
      ])
      if (!targets.length) return unchanged
      const schema = Schema.Struct(Object.fromEntries(targets.map((x) => [x.id, Schema.String] as const)))
      const model = yield* router.modelFor("polish")
      const { invocation, resolved } = storyInvocation(router, "polish", model, { execution: input.execution })
      const messages = polishDocument({ ...input, execution: invocation.execution }, plan, targets, router.hat)
      const prose =
        invocation.execution === "agent"
          ? yield* runCommittedAgentStage({
              slot: "polish",
              invocation,
              about: { resolved },
              messages,
              commitSchema: schema,
              tools: {
                ...stageTools("polish", input.view ?? observeInput(input), invocation.capabilities),
                polish_scan: loopTool(
                  getPolishScanInput(),
                  "Scan candidate prose for lexicon and echo hits before committing replacements.",
                  async ({ text }) => {
                    const found = planPolish({ ...input, prose: text, minLength: 0 }, false)
                    return { ok: true, value: [...found.zeroTargets, ...found.cappedTargets, ...found.echoTargets] }
                  },
                ),
              },
              validateCommit: (out) => ({ ok: true, value: splice(text, targets, out) }),
            })
          : yield* invocation
              .run(router.object("polish", schema, (m) => messages(m, invocation), { resolved }))
              .pipe(Effect.map((out) => splice(text, targets, out)))
      const changed = prose !== text
      return { prose, changed, ...(changed && { rawProse: text }), callsMade: 0 }
    })
    const result = yield* Effect.provideService(work, TraceSinkRef, counted)
    return { ...result, callsMade }
  })

export const polishOp = /* @__PURE__ */ defineOp({
  name: "polish",
  title: "Polish prose",
  description:
    "Revise prose flagged by lexicon, echo or guard checks. Returns the original alongside changed prose and reports model call count.",
  input: PolishInput,
  output: PolishOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: (input) => executePolish(input),
})
