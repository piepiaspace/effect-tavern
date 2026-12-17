// Theater: a side product of an established scene (a letter, a status card, a reaction), each its own call, shaped by the
// product's own schema. Before a scene's automatic theaters run, a decision model may judge which have nothing to do
// with it.
import { Context, Effect, Schema } from "effect"
import { holds, type State as Paths } from "../cond.ts"
import { theaterQuestions, theaterSkips } from "../decision.ts"
import { Catalog, compileTheaterSchema, Theater, theaterAsk } from "../theater.ts"
import { asCapabilityError, CapabilityError, ModelRouter, type CallAbout, type ModelFailure } from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { EstablishedScene, sceneOf } from "./record.ts"
import { routed, type RouteModels } from "./router.ts"

export const TheaterInput = Schema.Struct({
  theater: Theater,
  scene: EstablishedScene,
  /** `auto`: the scene's own run, which skips a product whose `when` does not hold; `demand`: asked for by name. */
  mode: Schema.Literals(["auto", "demand"]),
  /** The scene's condition scope (`state`, `derived`, `meta`, `lore`): the product's `when`, its text's holes
   *  and its catalogs' gates read it. */
  context: Schema.Record(Schema.String, Schema.Json),
  /** The state as the product may see it; none when the card keeps none. */
  visibleState: Schema.optionalKey(Schema.Json),
  catalogs: Schema.optionalKey(Schema.Array(Catalog)),
  standingContext: Schema.optionalKey(OffstageContext),
})
export type TheaterInput = Omit<typeof TheaterInput.Type, "context"> & {
  readonly context: Paths
  /** How the call reports the products it asked (a story's carry where each came from, session.ts `Asked`). */
  readonly asks?: CallAbout["asks"]
}

/** The product's answer by its id; empty when it did not run. */
export const TheaterOutput = Schema.Record(Schema.String, Schema.Json)
export type TheaterOutput = Readonly<Record<string, unknown>>

export const executeTheater = (input: TheaterInput): Effect.Effect<TheaterOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const { theater: t, mode } = input
    const context: Paths = input.context
    if (mode === "auto" && t.when && !holds(t.when, context)) return {}
    const compiled = compileTheaterSchema(t, input.catalogs ?? [], context)
    if (!compiled) return {}
    const router = yield* ModelRouter
    const { prose, input: line } = sceneOf(input.scene)
    const out = yield* router.object(
      "record",
      Schema.Struct({ [t.id]: compiled as Schema.Codec<unknown> }),
      offstageFor(
        { ...input.standingContext, input: line },
        router.hat,
      )({
        stage: "record",
        state: input.visibleState === undefined ? undefined : JSON.stringify(input.visibleState),
        asks: [`${t.id}: ${theaterAsk(t, context)}`],
        prose,
      }),
      { product: t.id, ...(input.asks && { asks: input.asks }), mode },
    )
    return { [t.id]: out[t.id] }
  })

export const TheaterJudgeInput = Schema.Struct({
  scene: EstablishedScene,
  products: Schema.Array(Theater),
})
export type TheaterJudgeInput = typeof TheaterJudgeInput.Type
/** The products a decision model reads as clearly unrelated to the scene; none judged (no decision model, a failed
 *  or blocked call) skips none. */
export const TheaterJudgeOutput = Schema.Struct({ skip: Schema.Array(Schema.String) })
export type TheaterJudgeOutput = typeof TheaterJudgeOutput.Type

/** The products with a `judge` asked together of the decision model. The pass sends the scene whole. */
export const judgeTheaters = (input: TheaterJudgeInput): Effect.Effect<TheaterJudgeOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const judged = input.products.filter((p) => p.judge)
    if (!judged.length) return { skip: [] }
    const router = yield* ModelRouter
    const { prose, input: line } = sceneOf(input.scene)
    const q = theaterQuestions({ scene: prose, input: line, products: judged })
    const skip = yield* router.decide(
      "record",
      q.state,
      q.questions,
      (answers) => {
        const r = theaterSkips(answers, judged)
        return { lines: r.lines, value: r.skip }
      },
      { semantic: true, exposure: "full" },
    )
    return { skip: skip ?? [] }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class TheaterCapability extends Context.Service<
  TheaterCapability,
  {
    readonly execute: (input: TheaterInput) => Effect.Effect<TheaterOutput, CapabilityError, ModelRouter>
    readonly judge: (input: TheaterJudgeInput) => Effect.Effect<TheaterJudgeOutput, CapabilityError, ModelRouter>
  }
>()("tavern/TheaterCapability") {
  static readonly live: TheaterCapability["Service"] = {
    execute: (input) => executeTheater(input).pipe(Effect.mapError(asCapabilityError("theater"))),
    judge: (input) => judgeTheaters(input).pipe(Effect.mapError(asCapabilityError("theater"))),
  }
}

export const theater = (input: TheaterInput, models: RouteModels): Promise<TheaterOutput> =>
  Effect.runPromise(routed(TheaterCapability.live.execute(input), models))
export const judgeTheater = (input: TheaterJudgeInput, models: RouteModels): Promise<TheaterJudgeOutput> =>
  Effect.runPromise(routed(TheaterCapability.live.judge(input), models))
