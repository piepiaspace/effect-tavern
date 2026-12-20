// The prompt compiler: the exact document a stage would send, with no model asked. Narrate's from its request; an
// off-stage stage's from a stage name and that stage's own input, through the document function the stage itself
// sends (each capability's), so the two cannot drift. No decision model is bound, so the document is the one a caller
// with none would send (lookup's choice of what to read, polish over its lexicon and echo hits); in a code sandbox, on a
// model that takes tools, lookup, record and dream send their Code Mode documents. A divert asks only the decision
// model and has no document of its own.
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Option, Schema } from "effect"
import { Hat } from "../fragment.ts"
import { Rejected } from "../rejected.ts"
import { DreamInput, dreamDocument } from "./dream.ts"
import { CapabilityError, CodeSandbox, sandboxedLogic } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { compileLookup, lookupDocument, LookupInput } from "./lookup.ts"
import { codeTargets, planPolish, polishDocument, PolishInput } from "./polish.ts"
import { CompiledPromptJson, narrateDocument, NarratePromptRequest } from "./prompt.ts"
import { compiledOf, recordDocument, recordInCode, RecordInput } from "./record.ts"
import { theaterCall, TheaterInput } from "./theater.ts"

/** The model the document is for: its hat, and what of its connection shapes the document (its format and tool
 *  support decide whether a stage runs as Code Mode when a code sandbox is provided). */
const ForModel = {
  hat: Schema.optionalKey(Hat),
  wire: Schema.optionalKey(
    Schema.Struct({
      format: Schema.optionalKey(Schema.Literals(["anthropic", "openai-compatible", "gemini"])),
      model: Schema.optionalKey(Schema.String),
      tools: Schema.optionalKey(Schema.Boolean),
      prefill: Schema.optionalKey(Schema.Boolean),
      reasoningBack: Schema.optionalKey(Schema.Boolean),
    }),
  ),
}

export const OffstageCompileInput = Schema.Union([
  Schema.Struct({ stage: Schema.Literal("lookup"), input: LookupInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("polish"), input: PolishInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("record"), input: RecordInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("theater"), input: TheaterInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("dream"), input: DreamInput, ...ForModel }),
])
export type OffstageCompileInput = typeof OffstageCompileInput.Type

export const CompiledOffstage = Schema.Struct({
  /** The slot the stage's model answers on; absent, with no messages, when this input asks no model (nothing to
   *  polish, a state with no fields, too few turns to dream over). */
  slot: Schema.optionalKey(Schema.String),
  messages: Schema.Array(Schema.Json),
})
export interface CompiledOffstage {
  readonly slot?: string
  readonly messages: readonly Message[]
}

type Document = ((model: Model) => Message[]) | undefined

/** The stage's document for `input`, and the slot it is sent on. */
const documentOf = (input: OffstageCompileInput, model: Model, sandbox: boolean) => {
  const hatOf = () => input.hat
  const codeMode = sandbox && model.tools !== false
  const on = (slot: string, document: Document) => Effect.succeed({ slot, document })
  switch (input.stage) {
    case "lookup":
      return Effect.map(compileLookup(input.input, hatOf), (at) => ({
        slot: "lookup",
        document: lookupDocument(at, codeMode),
      }))
    case "polish": {
      const plan = planPolish(input.input, false)
      const targets = plan.idle ? [] : codeTargets(input.input, plan)
      return on("polish", targets.length ? polishDocument(input.input, plan, targets, hatOf) : undefined)
    }
    case "record":
      return Effect.gen(function* () {
        const record = input.input
        if (compiledOf(record.stateSpec).isEmpty) return { slot: "record", document: undefined }
        // the card's code decides only whether record runs as Code Mode, which a sandbox alone runs
        const logic = sandbox && record.logic !== undefined ? yield* sandboxedLogic("record", record.logic) : undefined
        const inCode = recordInCode(record, logic, { tools: model.tools, sandbox })
        return { slot: "record", document: recordDocument(record, hatOf, inCode) }
      })
    case "theater":
      return on("record", theaterCall(input.input, hatOf)?.document)
    case "dream":
      return Effect.map(dreamDocument(input.input, hatOf, codeMode), (document) => ({ slot: "direct", document }))
  }
}

/** The document the stage would send for `input`, with no model asked. */
export const compileOffstageStage = (input: OffstageCompileInput): Effect.Effect<CompiledOffstage, CapabilityError> =>
  Effect.gen(function* () {
    const model: Model = {
      format: input.wire?.format ?? "openai-compatible",
      model: input.wire?.model ?? "",
      prefill: input.wire?.prefill ?? true,
      ...(input.wire?.tools !== undefined && { tools: input.wire.tools }),
      ...(input.wire?.reasoningBack !== undefined && { reasoningBack: input.wire.reasoningBack }),
      ...(input.hat && { hat: input.hat.id }),
    }
    const sandbox = yield* Effect.serviceOption(CodeSandbox)
    const { slot, document } = yield* documentOf(input, model, Option.isSome(sandbox))
    return document ? { slot, messages: document(model) } : { messages: [] }
  }).pipe(
    Effect.mapError(
      (e: Rejected | CapabilityError) =>
        new CapabilityError({
          capability: "prompt",
          code: e instanceof CapabilityError ? e.code : "rejected",
          message: `${input.stage}: ${e.message}`,
        }),
    ),
  )

export const promptNarrateOp = /* @__PURE__ */ defineOp({
  name: "prompt.narrate",
  title: "Compile a narrate document",
  description:
    "The narrate document a card would send for a turn, compiled with no model: the card whole (cards.read gives one), the player's line as input.text, and the history, state text and player's rows when they matter. By a card's id, under the player's own settings: prompt.preview.",
  input: NarratePromptRequest,
  output: CompiledPromptJson,
  effects: {},
  tier: "deferred",
  example: {
    card: {
      id: "gate",
      fiction: [{ id: "keeper", text: "A keeper guards the gate." }],
      greetings: [],
      lore: [],
      guard: [],
    },
    history: [{ role: "assistant", text: "The gate is shut." }],
    input: { text: "I knock." },
  },
  run: narrateDocument,
})

export const promptOffstageOp = /* @__PURE__ */ defineOp({
  name: "prompt.offstage",
  title: "Compile an off-stage document",
  description:
    "The document an off-stage stage (lookup, polish, record, theater, dream) would send, compiled with no model: name the stage and give that stage's own input.",
  input: OffstageCompileInput,
  output: CompiledOffstage,
  effects: {},
  tier: "deferred",
  example: {
    stage: "lookup",
    input: {
      card: {
        id: "gate",
        fiction: [{ id: "keeper", text: "A keeper guards the gate." }],
        greetings: [],
        lore: [],
        guard: [],
      },
      input: { text: "Where is the well?" },
    },
  },
  run: compileOffstageStage,
})
