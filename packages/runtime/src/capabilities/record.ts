// Record: the state a scene leaves behind, read from what is established (narrated or supplied prose, or facts set down
// by the caller), never from what the player only meant to do. The model answers a sparse draft of the state, or, in
// the code sandbox on a model with tools, runs code over a whole clone of it (Code Mode, for a complex state or a card
// whose code normalizes); either is baked by the same code into JSON patches over the prior state. A story's record and
// an outside caller's are this one call: the story hands in its compiled handles, a caller JSON compiled here.
import { Effect, Option, Schema } from "effect"
import { holds, type Cond, type State as Paths } from "../cond.ts"
import { utf8Bytes } from "../context-engine/evidence.ts"
import { sandboxSessionFor } from "../context-engine/sandbox-session.ts"
import { isRecord, RECORD_STATE_SNAPSHOT_MAX_BYTES, shouldUseRecordCodeMode } from "../context-engine/shared.ts"
import type { Hat } from "../fragment.ts"
import { expand } from "../names.ts"
import { recordAsk } from "../request.ts"
import {
  applyPatch,
  compileState,
  JsonPatchOp,
  mergeDraft,
  recordOutputSchema,
  StateSpec,
  type CompiledState,
} from "../state.ts"
import { completeDraft } from "../state-authority.ts"
import { catalogSelectionHints, validateCatalogChanges } from "../state-catalog.ts"
import type { CompiledLogic } from "../state-check.ts"
import { Catalog } from "../theater.ts"
import { historyOf, type History } from "./engine.ts"
import { CapabilityError, CodeSandbox, ModelRouter, sandboxedLogic, type ModelFailure } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { NoteJson, TranscriptTurn } from "./transcript.ts"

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
  /** The seed the card's `normalize` and Code Mode run under. */
  seed: Schema.optionalKey(Schema.Number),
  /** The card's code (`card.logic`): its `normalize` shapes what Record writes, run in the code sandbox the caller
   *  provides. */
  logic: Schema.optionalKey(Schema.String),
  /** The history the scene closes, oldest first, the scene's own turn last, and the notes in force there: what Code
   *  Mode may read. */
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
})

export const RecordOutput = Schema.Struct({
  patches: Schema.Array(JsonPatchOp),
  events: Schema.Array(Schema.String),
})
export type RecordOutput = typeof RecordOutput.Type

type Json = typeof RecordInput.Type
/** Record's input: its state's shape, the card's code and its history given as JSON (spec, source, turns and notes) or
 *  as the process's compiled handles (a story's own: its compiled state and code, its branch with its notes and
 *  evidence). */
export type RecordInput = Omit<Json, "stateSpec" | "context" | "logic" | "turns" | "notes"> & {
  readonly stateSpec: StateSpec | CompiledState
  readonly context?: Paths
  readonly logic?: string | Pick<CompiledLogic, "hasNormalize" | "normalize">
} & (Pick<Json, "turns" | "notes"> | { readonly history: History })

export const compiledOf = (spec: StateSpec | CompiledState): CompiledState =>
  "bakePatch" in spec ? spec : compileState(spec)

const historyIn = (input: RecordInput): History =>
  "history" in input ? input.history : historyOf(input.turns, input.notes)
const gateOf = (input: RecordInput) => {
  const context: Paths = input.context ?? { state: input.priorState }
  return (when: unknown) => holds(when as Cond, context)
}

/** Whether Record runs as Code Mode: a code sandbox, a model with tools, and a state the sparse draft cannot carry
 *  (a complex shape, or code that normalizes it). */
export const recordInCode = (
  input: Pick<RecordInput, "stateSpec">,
  logic: Pick<CompiledLogic, "hasNormalize"> | undefined,
  on: { readonly tools?: boolean | undefined; readonly sandbox: boolean },
) =>
  shouldUseRecordCodeMode({
    compiledState: compiledOf(input.stateSpec),
    ...(logic && { compiledLogic: logic }),
    model: on.tools === undefined ? {} : { tools: on.tools },
    hasSandbox: on.sandbox,
  })

/** Record's document for the model that reads it: the prior state (in Code Mode, inline only when small: the sandbox
 *  reads it), the shape it may write (in Code Mode with the catalogs' open items named, as no schema holds them), and
 *  the scene. */
export const recordDocument = (input: RecordInput, hatOf: (id: string) => Hat | undefined, codeMode = false) => {
  const compiled = compiledOf(input.stateSpec)
  const { prose, input: line } = sceneOf(input.scene)
  const schema = expand(compiled.tsSignature, input.standingContext?.names ?? {})
  const state = JSON.stringify(input.priorState)
  return offstageFor(
    { ...input.standingContext, input: line },
    hatOf,
  )(
    codeMode
      ? recordAsk({
          state: utf8Bytes(state) <= RECORD_STATE_SNAPSHOT_MAX_BYTES ? state : undefined,
          schema: [schema, catalogSelectionHints(compiled, input.catalogs ?? [], gateOf(input))]
            .filter(Boolean)
            .join("\n"),
          prose,
          codeMode: true,
        })
      : recordAsk({ state, schema, prose }),
  )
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
    const sandbox = yield* Effect.serviceOption(CodeSandbox)
    const base = input.priorState
    const gate = gateOf(input)
    const logic = typeof input.logic === "string" ? yield* sandboxedLogic("record", input.logic) : input.logic
    const normalize = logic?.hasNormalize
      ? (next: Schema.Json, prev: Schema.Json) => logic.normalize(next, prev, input.seed)
      : undefined
    /** The state the scene leaves, as patches: a draft merged over the prior state, or the whole state Code Mode
     *  returns, baked alike. What card.logic owns is completed by the harness, never written, here; its normalize runs
     *  after. */
    const bake = (next: Schema.Json, events: readonly string[]): RecordOutput => {
      const patches = compiled.bakePatch(base, completeDraft(compiled, base, next), normalize)
      validateCatalogChanges(compiled, base, applyPatch(base, patches), input.catalogs ?? [], gate)
      return { patches, events: [...events] }
    }
    const model = yield* router.modelFor("record")
    const { path, notes, evidence, runCodeModeEffect = Option.getOrUndefined(sandbox)?.runCodeMode } = historyIn(input)
    if (runCodeModeEffect && recordInCode(input, logic, { tools: model.tools, sandbox: true })) {
      return yield* sandboxSessionFor({ evidence, runCodeModeEffect })<RecordOutput>({
        phase: "record",
        messages: recordDocument(input, router.hat, true),
        model,
        seed: input.seed ?? 0,
        host: {
          anchorNodeId: path.at(-1)?.id ?? null,
          anchorPath: path,
          notes,
          state: base,
          compiled,
          derived: (input.context?.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
        },
        // a script returns the whole next state from a clone (never through `mergeDraft`, which would double an
        // `x-fold: "append"` array or bring back a dynamic key it deleted)
        validateCommit: (value) => {
          if (!isRecord(value)) return { ok: false, message: "commit value must be an object `{ state?, events? }`" }
          const events = value["events"]
          if (events !== undefined && (!Array.isArray(events) || !events.every((x) => typeof x === "string")))
            return { ok: false, message: "`events` must be an array of strings" }
          try {
            return {
              ok: true,
              value: bake((value["state"] as Schema.Json | undefined) ?? base, events ?? []),
            }
          } catch (cause) {
            return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
          }
        },
      })
    }
    let settled: RecordOutput = { patches: [], events: [] }
    const schema = recordOutputSchema(compiled, input.catalogs ?? [], gate)
    yield* router.object("record", schema as Schema.Codec<unknown>, recordDocument(input, router.hat), {
      resolved: model,
      validate: (value) => {
        const raw = value as { state?: Schema.Json; events?: readonly string[] }
        settled = bake(raw.state !== undefined ? mergeDraft(base, raw.state, compiled) : base, raw.events ?? [])
      },
    })
    return settled
  })
}

export const recordOp = /* @__PURE__ */ defineOp({
  name: "record",
  title: "Record a scene's state",
  description: "the state a scene leaves behind, read from established prose or facts",
  input: RecordInput,
  output: RecordOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  group: "story",
  run: executeRecord,
})
