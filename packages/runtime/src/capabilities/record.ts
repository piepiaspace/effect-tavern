// Record: the state a scene leaves behind, read from what is established (narrated or supplied prose, or facts set down
// by the caller), never from what the player only meant to do. The model answers a sparse draft of the state; code
// bakes it into JSON patches over the prior state.
import { Context, Effect, Schema } from "effect"
import { holds, type Cond, type State as Paths } from "../cond.ts"
import { expand } from "../names.ts"
import { recordAsk } from "../request.ts"
import { compileState, JsonPatchOp, mergeDraft, recordOutputSchema, StateSpec, type CompiledState } from "../state.ts"
import type { CompiledLogic } from "../state-check.ts"
import { Catalog } from "../theater.ts"
import { asCapabilityError, CapabilityError, ModelRouter, type ModelFailure } from "./env.ts"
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
})

export const RecordOutput = Schema.Struct({
  patches: Schema.Array(JsonPatchOp),
  events: Schema.Array(Schema.String),
})
export type RecordOutput = typeof RecordOutput.Type

/** Record's input, its state given as the JSON spec or as the process's compiled handle, and the card's compiled
 *  logic when its `normalize` should shape what Record writes. */
export type RecordInput = Omit<typeof RecordInput.Type, "stateSpec" | "context"> & {
  readonly stateSpec: StateSpec | CompiledState
  readonly context?: Paths
  readonly logic?: Pick<CompiledLogic, "hasNormalize" | "normalize">
}

export const compiledOf = (spec: StateSpec | CompiledState): CompiledState =>
  "bakePatch" in spec ? spec : compileState(spec)

export const executeRecord = (input: RecordInput): Effect.Effect<RecordOutput, ModelFailure, ModelRouter> =>
  Effect.gen(function* () {
    const compiled = compiledOf(input.stateSpec)
    if (compiled.isEmpty) return { patches: [], events: [] }
    const router = yield* ModelRouter
    const base = input.priorState
    const context: Paths = input.context ?? { state: base }
    const { prose, input: line } = sceneOf(input.scene)
    const names = input.standingContext?.names ?? {}
    const logic = input.logic
    const normalize = logic?.hasNormalize
      ? (next: Schema.Json, prev: Schema.Json) => logic.normalize(next, prev, input.seed)
      : undefined
    const schema = recordOutputSchema(compiled, input.catalogs ?? [], (when) => holds(when as Cond, context))
    let settled: RecordOutput = { patches: [], events: [] }
    yield* router.object(
      "record",
      schema as Schema.Codec<unknown>,
      offstageFor(
        { ...input.standingContext, input: line },
        router.hat,
      )(recordAsk({ state: JSON.stringify(base), schema: expand(compiled.tsSignature, names), prose })),
      {
        // A sparse draft over the prior state.
        validate: (value) => {
          const raw = value as { state?: Schema.Json; events?: readonly string[] }
          settled = {
            patches: compiled.bakePatch(
              base,
              raw.state !== undefined ? mergeDraft(base, raw.state, compiled) : base,
              normalize,
            ),
            events: raw.events ?? [],
          }
        },
      },
    )
    return settled
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class RecordCapability extends Context.Service<
  RecordCapability,
  { readonly execute: (input: RecordInput) => Effect.Effect<RecordOutput, CapabilityError, ModelRouter> }
>()("tavern/RecordCapability") {
  static readonly live: RecordCapability["Service"] = {
    execute: (input) => executeRecord(input).pipe(Effect.mapError(asCapabilityError("record"))),
  }
}

export const record = (input: RecordInput, models: RouteModels): Promise<RecordOutput> =>
  Effect.runPromise(routed(RecordCapability.live.execute(input), models))
