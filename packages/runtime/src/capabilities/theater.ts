import { agentIdOf, isCardRole, openHandle } from "../agents/index.ts"
import { decisionAgent, openWork, roleForWork } from "../story-agents.ts"
import { Rejected, toRejected } from "../rejected.ts"
import { stageTools } from "../stage-tools/index.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import { observationFields, observeInput } from "./observation.ts"
import { runCommittedAgentStage } from "../stage-execution.ts"
// Theater: a side product of an established scene (a letter, a status card, a reaction), each its own call, shaped by the
// product's own schema. Before a scene's automatic theaters run, a decision model may judge which have nothing to do
// with it.
import { Effect, Schema } from "effect"
import { holds, type State as Paths } from "../cond.ts"
import { cond } from "../phrase.ts"
import { theaterQuestions, theaterSkips } from "../decision.ts"
import { Catalog, compileTheaterSchema, inputPhaseProblem, Theater, theaterAsk, theaterInputPhase } from "../theater.ts"
import { CardId } from "../ids.ts"
import { ModelRouter, type CallAbout } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { EstablishedScene, sceneOf } from "./record.ts"

export const TheaterInput = Schema.Struct({
  ...observationFields,
  theater: Theater,
  /** The card the theater is of, whose companion a local `agentRef` names; the card the call's roles come with when
   *  absent. */
  cardId: Schema.optionalKey(CardId),
  scene: EstablishedScene,
  /** `auto`: the scene's own run, which skips a product whose `when` does not hold; `demand`: asked for by name. */
  mode: Schema.Literals(["auto", "demand"]),
  /** The scene's condition scope (`state`, `derived`, `meta`, `lore`): the product's `when`, its text's holes
   *  and its catalogs' gates read it. */
  context: Schema.Record(Schema.String, Schema.Json),
  /** The state as the product may see it; none when the card keeps none. Read by a `postState` product alone: a `scene`
   *  one is given no state, in its document or by a tool. */
  visibleState: Schema.optionalKey(Schema.Json),
  catalogs: Schema.optionalKey(Schema.Array(Catalog)),
  standingContext: Schema.optionalKey(OffstageContext),
})
export type TheaterInput = Omit<typeof TheaterInput.Type, "context"> & {
  readonly context: Paths
  /** What the story lets the role that writes this read, built only when it runs as a loop. */
  readonly view?: (companion: boolean) => StageView
  /** How the call reports the products it asked (a story's carry where each came from, session.ts `Asked`). */
  readonly asks?: CallAbout["asks"]
}

/** The product's answer by its id; empty when it did not run. */
export const TheaterOutput = /* @__PURE__ */ Schema.Record(Schema.String, Schema.Json)
export type TheaterOutput = Readonly<Record<string, unknown>>

const wrappedTheaterSchemas = new WeakMap<
  Schema.Top,
  Map<string, Schema.Struct<Record<string, Schema.Codec<unknown>>>>
>()
const wrapTheaterSchema = (id: string, compiled: Schema.Top) => {
  let byId = wrappedTheaterSchemas.get(compiled)
  if (!byId) {
    byId = new Map()
    wrappedTheaterSchemas.set(compiled, byId)
  }
  let wrapped = byId.get(id)
  if (!wrapped) {
    wrapped = Schema.Struct({ [id]: compiled as Schema.Codec<unknown> })
    byId.set(id, wrapped)
  }
  return wrapped
}

/** The product's call: its answer's shape and its document for the model that writes it. None when it does not run
 *  (an automatic product whose `when` does not hold, a shape with nothing left to take). One that reads the state in the
 *  phase that has none is refused, whoever declared it. */
export const theaterCall = (input: TheaterInput) => {
  const { theater: t, mode, context } = input
  const phase = inputPhaseProblem(t)
  if (phase) throw new Rejected({ message: `Theater ${t.id}: ${phase}` })
  if (mode === "auto" && t.when && !holds(t.when, context))
    return { skipped: `Automatic theater ${t.id}: when is false (${cond(t.when, (path) => path)}).` }
  const compiled = compileTheaterSchema(t, input.catalogs ?? [], context)
  if (!compiled) return { skipped: `Theater ${t.id}: a required catalog field has no open item.` }
  const { prose, input: line } = sceneOf(input.scene)
  const visibleState = theaterInputPhase(t) === "postState" ? input.visibleState : undefined
  const document = (agent: boolean) =>
    offstageFor({ ...input.standingContext, input: line })({
      stage: "record",
      agent,
      state: visibleState === undefined ? undefined : JSON.stringify(visibleState),
      asks: [`${t.id}: ${theaterAsk(t, context)}`],
      prose,
    })
  return {
    schema: wrapTheaterSchema(t.id, compiled),
    document,
  }
}

/** The role a product is written by, when its theater names one. */
export const productRole = (
  { theater: { agentRef }, cardId }: Pick<TheaterInput, "theater" | "cardId">,
  roles: Pick<ModelRouter["Service"], "agents" | "cardId">,
) =>
  Effect.try({
    try: () =>
      agentRef === undefined
        ? undefined
        : roleForWork("product", roles.agents?.(), agentIdOf(agentRef, cardId ?? roles.cardId)),
    catch: toRejected,
  })

export const executeTheater = (input: TheaterInput) =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const call = yield* Effect.try({ try: () => theaterCall(input), catch: toRejected })
    if (!call.document) return {}
    const { theater: t, mode } = input
    const about = {
      product: t.id,
      ...(input.asks && { asks: input.asks }),
      mode,
    }
    const role = yield* productRole(input, router)
    const { invocation, about: ran } = yield* openWork(router, "product", {
      slot: "record",
      about,
      execution: input.execution,
      inputPhase: theaterInputPhase(t),
      role,
    })
    const messages = call.document(invocation.execution === "agent")
    const companion = isCardRole(role)
    const out =
      invocation.execution === "agent"
        ? yield* runCommittedAgentStage({
            slot: "record",
            invocation,
            messages,
            about: { ...ran, ...about },
            commitSchema: call.schema,
            tools: stageTools(
              "theater",
              input.view?.(companion) ?? observeInput(input, { state: input.visibleState }, companion),
              invocation.capabilities,
            ),
            validateCommit: (value) => ({ ok: true, value }),
          })
        : yield* invocation.run(
            router.object("record", call.schema, (m) => messages(m, invocation), { ...ran, ...about }),
          )
    return { [t.id]: out[t.id] }
  })

export const TheaterJudgeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    scene: EstablishedScene,
    products: Schema.Array(Theater),
  }))()
export type TheaterJudgeInput = typeof TheaterJudgeInput.Type
/** The products a decision model reads as clearly unrelated to the scene; none judged (no decision model, a failed
 *  or blocked call) skips none. */
export const TheaterJudgeOutput = /* @__PURE__ */ (() => Schema.Struct({ skip: Schema.Array(Schema.String) }))()
export type TheaterJudgeOutput = typeof TheaterJudgeOutput.Type

/** The products with a `judge` asked together of the decision model. The pass sends the scene whole. */
export const judgeTheaters = (input: TheaterJudgeInput) =>
  Effect.gen(function* () {
    const judged = input.products.filter((p) => p.judge)
    if (!judged.length) return { skip: [] }
    const router = yield* ModelRouter
    const { prose, input: line } = sceneOf(input.scene)
    const q = theaterQuestions({ scene: prose, input: line, products: judged })
    const invocation = openHandle(roleForWork("judge", router.agents?.())).prepare("judge")
    const skip = yield* invocation.run(
      router.decide(
        "record",
        q.state,
        q.questions,
        (answers) => {
          const r = theaterSkips(answers, judged)
          return { lines: r.lines, value: r.skip }
        },
        { exposure: "full", agent: decisionAgent("judge", router.agents?.()) },
      ),
    )
    return { skip: skip ?? [] }
  })

export const theaterGenerateOp = /* @__PURE__ */ defineOp({
  name: "theater.generate",
  title: "Generate a side product",
  description: "Generate one side product from an established scene and its product specification.",
  input: TheaterInput,
  output: TheaterOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeTheater,
})

export const theaterJudgeOp = /* @__PURE__ */ defineOp({
  name: "theater.judge",
  title: "Judge side products",
  description: "Evaluate product judge criteria against a scene with the decision model. Returns product ids to skip.",
  input: TheaterJudgeInput,
  output: TheaterJudgeOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: judgeTheaters,
})
