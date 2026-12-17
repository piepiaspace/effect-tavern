// Record: the state a scene leaves behind, read from what is established (narrated or supplied prose, or facts set down
// by the caller), never from what the player only meant to do. The model answers a sparse draft of the state; code
// bakes it into JSON patches over the prior state.
import { Context, Effect, Schema } from "effect"
import { holds, type Cond, type State as Paths } from "../cond.ts"
import { expand } from "../names.ts"
import { recordAsk } from "../request.ts"
import { compileState, JsonPatchOp, mergeDraft, recordOutputSchema, StateSpec, type CompiledState } from "../state.ts"
import { refuseLogicOwned } from "../state-authority.ts"
import type { Hat } from "../fragment.ts"
import type { CompiledLogic } from "../state-check.ts"
import { Catalog } from "../theater.ts"
import {
  asCapabilityError,
  CapabilityError,
  CodeSandbox,
  ModelRouter,
  sandboxedLogic,
  type ModelFailure,
} from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { routed, type RouteModels } from "./router.ts"

/** What Record may read as having happened. A player's line is never one: it is what they meant, not what came of it. */
export const EstablishedScene = Schema.Union([
  /** Prose that stands, narrated or supplied, with the player's line and note that led to it as their context. */
  Schema.Struct({
    kind: Schema.Literal("prose"),
    prose: Schema.String,
    playerLine: Schema.optionalKey(Schema.String),
    playerNote: Schema.optionalKey(Schema.String),
  }),
  /** No prose: what happened, as the caller sets it down. */
  Schema.Struct({ kind: Schema.Literal("facts"), facts: Schema.String }),
])
export type EstablishedScene = typeof EstablishedScene.Type

/** The scene's text as a stage reads it, and the player's line beside it. */
export const sceneOf = (scene: EstablishedScene) =>
  scene.kind === "prose"
    ? {
        prose: scene.prose,
        input: {
          text: scene.playerLine ?? "",
          ...(scene.playerNote !== undefined && { note: scene.playerNote }),
        },
      }
    : { prose: scene.facts, input: { text: "" } }

export const RecordInput = Schema.Struct({
  stateSpec: StateSpec,
  priorState: Schema.Json,
  scene: EstablishedScene,
  /** The standing context the stage reads (the player's line comes from the scene). */
  standingContext: Schema.optionalKey(OffstageContext),
  /** The card's catalogs, whose `when` gates which items a field may take. */
  catalogs: Schema.optionalKey(Schema.Array(Catalog)),
  /** The scene's condition scope (`state`, `derived`, `meta`, `lore`) those gates read; `{ state }` when absent. */
  context: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /** The seed the card's `normalize` runs under. */
  seed: Schema.optionalKey(Schema.Number),
  /** The card's code (`card.logic`): its `normalize` shapes what Record writes, run in the code sandbox the caller
   *  provides. */
  logic: Schema.optionalKey(Schema.String),
})

export const RecordOutput = Schema.Struct({
  patches: Schema.Array(JsonPatchOp),
  events: Schema.Array(Schema.String),
})
export type RecordOutput = typeof RecordOutput.Type

/** Record's input, its state and the card's code given as JSON (spec and source) or as the process's compiled
 *  handles. */
export type RecordInput = Omit<typeof RecordInput.Type, "stateSpec" | "context" | "logic"> & {
  readonly stateSpec: StateSpec | CompiledState
  readonly context?: Paths
  readonly logic?: string | Pick<CompiledLogic, "hasNormalize" | "normalize">
}

export const compiledOf = (spec: StateSpec | CompiledState): CompiledState =>
  "bakePatch" in spec ? spec : compileState(spec)

/** Record's document for the model that reads it: the prior state, the shape it may write, and the scene. */
export const recordDocument = (input: RecordInput, hatOf: (id: string) => Hat | undefined) => {
  const compiled = compiledOf(input.stateSpec)
  const { prose, input: line } = sceneOf(input.scene)
  const names = input.standingContext?.names ?? {}
  return offstageFor(
    { ...input.standingContext, input: line },
    hatOf,
  )(recordAsk({ state: JSON.stringify(input.priorState), schema: expand(compiled.tsSignature, names), prose }))
}

/** Record over the scene. Card code given as source is compiled in the caller's sandbox, refused when there is none; a
 *  compiled handle (a story's) never is. */
export function executeRecord(
  input: RecordInput & { readonly logic?: Exclude<RecordInput["logic"], string> },
): Effect.Effect<RecordOutput, ModelFailure, ModelRouter>
export function executeRecord(
  input: RecordInput,
): Effect.Effect<RecordOutput, ModelFailure | CapabilityError, ModelRouter>
export function executeRecord(
  input: RecordInput,
): Effect.Effect<RecordOutput, ModelFailure | CapabilityError, ModelRouter> {
  return Effect.gen(function* () {
    const compiled = compiledOf(input.stateSpec)
    if (compiled.isEmpty) return { patches: [], events: [] }
    const router = yield* ModelRouter
    const base = input.priorState
    const context: Paths = input.context ?? { state: base }
    const logic = typeof input.logic === "string" ? yield* sandboxedLogic("record", input.logic) : input.logic
    const normalize = logic?.hasNormalize
      ? (next: Schema.Json, prev: Schema.Json) => logic.normalize(next, prev, input.seed)
      : undefined
    const schema = recordOutputSchema(compiled, input.catalogs ?? [], (when) => holds(when as Cond, context))
    let settled: RecordOutput = { patches: [], events: [] }
    yield* router.object("record", schema as Schema.Codec<unknown>, recordDocument(input, router.hat), {
      // A sparse draft over the prior state.
      validate: (value) => {
        const raw = value as { state?: Schema.Json; events?: readonly string[] }
        const draft = raw.state !== undefined ? mergeDraft(base, raw.state, compiled) : base
        // what card.logic owns is read, never written, here
        refuseLogicOwned(compiled, base, draft)
        settled = {
          patches: compiled.bakePatch(base, draft, normalize),
          events: raw.events ?? [],
        }
      },
    })
    return settled
  })
}

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class RecordCapability extends Context.Service<
  RecordCapability,
  { readonly execute: (input: RecordInput) => Effect.Effect<RecordOutput, CapabilityError, ModelRouter> }
>()("tavern/RecordCapability") {
  static readonly live: RecordCapability["Service"] = {
    execute: (input) => executeRecord(input).pipe(Effect.mapError(asCapabilityError("record"))),
  }
}

/** Record on `models`; card code given as source runs in `sandbox`. */
export const record = (
  input: RecordInput,
  models: RouteModels,
  sandbox?: CodeSandbox["Service"],
): Promise<RecordOutput> => Effect.runPromise(routed(RecordCapability.live.execute(input), models, sandbox))
