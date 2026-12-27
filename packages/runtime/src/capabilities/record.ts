import type { CapabilityPack } from "../agents/index.ts"
// Record: the state a scene leaves behind, read from what is established (narrated or supplied prose, or facts set down
// by the caller), never from what the player only meant to do. The model answers a sparse draft of the state, or, in
// agent mode with a sandbox, runs code over a visible clone. Both settle as JSON patches over the prior state. A story's record and
// an outside caller's are this one call: the story hands in its compiled handles, a caller JSON compiled here.
import { ExecutionMode } from "../plan.ts"
import { Effect, JsonPatch, Option, Schema } from "effect"
import { holds, type Cond, type State as Paths } from "../cond.ts"
import { utf8Bytes } from "../context-engine/evidence.ts"
import { hostApi } from "../context-engine/prompts.ts"
import { dataStageFor } from "../context-engine/data-stage.ts"
import { isRecord, RECORD_STATE_SNAPSHOT_MAX_BYTES } from "../context-engine/shared.ts"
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
import { PromptInputFields } from "../prompt-input.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { NoteJson, TranscriptTurn } from "./transcript.ts"

/** What Record may read as having happened. A player's line is never one: it is what they meant, not what came of it. */
export const EstablishedScene = Schema.Union([
  /** Prose that stands, narrated or supplied, with the player's line and note that led to it as their context. */
  Schema.Struct({
    kind: Schema.Literal("prose"),
    prose: Schema.String,
    attachments: PromptInputFields.attachments,
    playerLine: Schema.optionalKey(Schema.String),
    playerNote: Schema.optionalKey(Schema.String),
  }),
  /** No prose: what happened, as the caller sets it down. */
  Schema.Struct({ kind: Schema.Literal("facts"), facts: Schema.String, attachments: PromptInputFields.attachments }),
])
export type EstablishedScene = typeof EstablishedScene.Type

/** The scene's text as a stage reads it, and the player's line beside it. */
export const sceneOf = (scene: EstablishedScene) =>
  scene.kind === "prose"
    ? {
        prose: scene.prose,
        input: {
          ...(scene.attachments && { attachments: scene.attachments }),
          text: scene.playerLine ?? "",
          ...(scene.playerNote !== undefined && { note: scene.playerNote }),
        },
      }
    : { prose: scene.facts, input: { text: "", ...(scene.attachments && { attachments: scene.attachments }) } }

export const RecordInput = Schema.Struct({
  execution: Schema.optionalKey(ExecutionMode),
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

export const RecordOutput = /* @__PURE__ */ (() =>
  Schema.Struct({
    patches: Schema.Array(JsonPatchOp),
    events: Schema.Array(Schema.String),
  }))()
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

/** Record's document for the model that reads it: the prior state (in Code Mode, inline only when small: the sandbox
 *  reads it), the shape it may write (in Code Mode with the catalogs' open items named, as no schema holds them), and
 *  the scene. */
export const recordDocument = (
  input: RecordInput,
  hatOf: (id: string) => Hat | undefined,
  codeMode = false,
  capabilities?: ReadonlySet<CapabilityPack>,
) => {
  const compiled = compiledOf(input.stateSpec)
  const { prose, input: line } = sceneOf(input.scene)
  const schema = expand(compiled.tsSignature, input.standingContext?.names ?? {})
  const state = JSON.stringify(compiled.visibleState(input.priorState))
  return offstageFor(
    { ...input.standingContext, input: line },
    hatOf,
  )(
    input.execution === "agent"
      ? recordAsk({
          state:
            capabilities?.has("state") === false || utf8Bytes(state) <= RECORD_STATE_SNAPSHOT_MAX_BYTES
              ? state
              : undefined,
          schema: [schema, catalogSelectionHints(compiled, input.catalogs ?? [], gateOf(input))]
            .filter(Boolean)
            .join("\n"),
          prose,
          hostApi: codeMode
            ? hostApi(
                "record",
                {
                  state: true,
                  history: "history" in input || input.turns !== undefined,
                  notes: "history" in input || input.notes !== undefined,
                },
                capabilities,
              )
            : undefined,
          agent: true,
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
    const {
      path,
      notes,
      evidence,
      settleTurn,
      runCodeModeEffect = Option.getOrUndefined(sandbox)?.runCodeMode,
    } = historyIn(input)
    const schema = recordOutputSchema(compiled, input.catalogs ?? [], gate) as Schema.Codec<{
      state?: Schema.Json
      events?: readonly string[]
    }>
    const settle = (value: unknown, clone = false) => {
      if (!isRecord(value))
        return { ok: false as const, message: "commit value must be an object `{ state?, events? }`" }
      const events = value["events"]
      if (events !== undefined && (!Array.isArray(events) || !events.every((x) => typeof x === "string")))
        return { ok: false as const, message: "`events` must be an array of strings" }
      try {
        const draft = value["state"] as Schema.Json | undefined
        // Replay only what the visible clone changed. Hidden fields survive and append arrays land once.
        const next =
          draft === undefined
            ? base
            : clone
              ? applyPatch(base, JsonPatch.get(compiled.visibleState(base), draft))
              : mergeDraft(base, draft, compiled)
        return { ok: true as const, value: bake(next, events ?? []) }
      } catch (cause) {
        return { ok: false as const, message: cause instanceof Error ? cause.message : String(cause) }
      }
    }
    return yield* dataStageFor({ evidence, runCodeModeEffect })({
      phase: "record",
      execution: input.execution,
      model,
      seed: input.seed ?? 0,
      messages: (caps) => recordDocument({ ...input, execution: "agent" }, router.hat, caps.has("sandbox"), caps),
      direct: () => Effect.succeed(recordDocument({ ...input, execution: "direct" }, router.hat)),
      host: {
        anchorPath: "history" in input || input.turns !== undefined ? path : undefined,
        notes: "history" in input || input.notes !== undefined ? notes : undefined,
        state: base,
        compiled,
        ...(settleTurn && { settleTurn }),
        derived: (input.context?.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
      },
      schema,
      validateCommit: (value) => settle(value),
      validateClone: (value) => settle(value, true),
    })
  })
}

export const recordOp = /* @__PURE__ */ defineOp({
  name: "record",
  title: "Record a scene's state",
  description: "Extract state patches and events from established prose or explicit facts.",
  input: RecordInput,
  output: RecordOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeRecord,
})
