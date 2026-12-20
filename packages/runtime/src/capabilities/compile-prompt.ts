// The prompt compiler: the exact document a stage would send, with no model asked. Narrate's from its request; an
// off-stage stage's from a stage name and that stage's own input, through the document function the stage itself
// sends (each capability's), so the two cannot drift. No decision model is bound, so the document is the one a caller
// with none would send (lookup's choice of what to read, polish over its lexicon and echo hits); in a code sandbox, on a
// model that takes tools, lookup, record and dream send their Code Mode documents. A divert asks only the decision
// model and has no document of its own.
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Option, Schema } from "effect"
import { Hat } from "../fragment.ts"
import { ECHO_MIN_TURNS } from "../polish.ts"
import { Rejected } from "../rejected.ts"
import { DreamInput, dreamDocument } from "./dream.ts"
import { CapabilityError, CodeSandbox, sandboxedLogic } from "./env.ts"
import { compileLookup, lookupPlan, LookupInput } from "./lookup.ts"
import { codeTargets, planPolish, polishDocument, PolishInput } from "./polish.ts"
import { narrateDocument, NarratePromptRequest } from "./prompt.ts"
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

export interface CompiledOffstage {
  readonly slot?: string
  readonly messages: readonly Message[]
  /** Why the stage asks no model, present exactly when messages is empty. */
  readonly skipped?: string
}

const skip = (skipped: string): CompiledOffstage => ({ messages: [], skipped })

/** The document the stage would send for `input`, with no model asked. */
const compileOffstageStage = (input: OffstageCompileInput): Effect.Effect<CompiledOffstage, CapabilityError> =>
  Effect.gen(function* () {
    const model: Model = {
      format: input.wire?.format ?? "openai-compatible",
      model: input.wire?.model ?? "",
      prefill: input.wire?.prefill ?? true,
      ...(input.wire?.tools !== undefined && { tools: input.wire.tools }),
      ...(input.wire?.reasoningBack !== undefined && { reasoningBack: input.wire.reasoningBack }),
      ...(input.hat && { hat: input.hat.id }),
    }
    const service = yield* Effect.serviceOption(CodeSandbox)
    const sandbox = Option.isSome(service)
    const codeMode = sandbox && model.tools !== false
    const hatOf = () => input.hat
    const on = (slot: string, document: (model: Model) => Message[]) => ({ slot, messages: document(model) })
    switch (input.stage) {
      case "lookup": {
        const read = yield* compileLookup(input.input, hatOf)
        const call = lookupPlan(read, codeMode)
        return call.document ? on("lookup", call.document) : skip(call.skipped)
      }
      case "polish": {
        const polish = input.input
        const plan = planPolish(polish, false)
        const targets = plan.idle ? [] : codeTargets(polish, plan)
        if (targets.length) return on("polish", polishDocument(polish, plan, targets, hatOf))
        const { floor, echoScenes } = plan
        let why = "No lexicon or echo targets."
        if (polish.prose.length < floor) why = `Prose is ${polish.prose.length} characters, below minLength (${floor}).`
        else if (echoScenes === undefined) why = "No lexicon targets. Echo is disabled."
        else if (echoScenes < ECHO_MIN_TURNS)
          why = `No lexicon targets. Echo needs ${ECHO_MIN_TURNS} scenes in recentProse and has ${echoScenes}.`
        if (plan.judges.length || plan.motifs?.length)
          why += " Judges and guard lines need a decision model, which compilation never asks."
        return skip(why)
      }
      case "record": {
        const record = input.input
        if (compiledOf(record.stateSpec).isEmpty) return skip("The state declares no fields.")
        const logic = sandbox && record.logic !== undefined ? yield* sandboxedLogic("record", record.logic) : undefined
        const inCode = recordInCode(record, logic, { tools: model.tools, sandbox })
        return on("record", recordDocument(record, hatOf, inCode))
      }
      case "theater": {
        const call = theaterCall(input.input, hatOf)
        return call.document ? on("record", call.document) : skip(call.skipped)
      }
      case "dream": {
        const document = yield* dreamDocument(input.input, hatOf, codeMode)
        return on("direct", document)
      }
    }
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

/** The SDK needs the call and its decoder, without the catalog's declarations and examples. */
export const narrateCompiler = { name: "prompt.narrate", input: NarratePromptRequest, run: narrateDocument } as const
export const offstageCompiler = {
  name: "prompt.offstage",
  input: OffstageCompileInput,
  run: compileOffstageStage,
} as const
