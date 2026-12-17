// PromptCompiler: the exact document a stage would send, with no model asked. Narrate's from its request; an
// off-stage stage's from a stage name and that stage's own capability input, by running the capability itself over a
// router that keeps the first document handed to the stage's model and stops there. No decision model is bound, so
// the document is the one a caller with none would send (lookup's choice of what to read, polish over its lexicon and
// echo hits); a divert asks only the decision model and has no document of its own.
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { Context, Effect, Exit, Schema } from "effect"
import { Hat } from "../fragment.ts"
import { DreamInput, consolidateDream } from "./dream.ts"
import { CapabilityError, CodeSandbox, ModelRouter } from "./env.ts"
import { compactHandoff, HandoffInput } from "./handoff.ts"
import { executeLookup, LookupInput } from "./lookup.ts"
import { executePolish, PolishInput } from "./polish.ts"
import { narrateDocument, type CompiledPrompt, type NarratePromptRequest } from "./prompt.ts"
import { executeRecord, RecordInput } from "./record.ts"
import { executeTheater, TheaterInput } from "./theater.ts"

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
  Schema.Struct({ stage: Schema.Literal("handoff"), input: HandoffInput, ...ForModel }),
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

const capability = (input: OffstageCompileInput): Effect.Effect<unknown, unknown, ModelRouter> => {
  switch (input.stage) {
    case "lookup":
      return executeLookup(input.input)
    case "polish":
      return executePolish(input.input)
    case "record":
      return executeRecord(input.input)
    case "theater":
      return executeTheater(input.input)
    case "handoff":
      return compactHandoff(input.input)
    case "dream":
      return consolidateDream(input.input)
  }
}

/** The document the stage would send for `input`, read off the capability's own run. */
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
    let kept: CompiledOffstage | undefined
    const keep = (slot: string, messages: (model: Model) => Message[]) =>
      Effect.suspend(() => {
        kept ??= { slot, messages: messages(model) }
        return Effect.interrupt
      })
    const router: ModelRouter["Service"] = {
      modelFor: () => Effect.succeed(model),
      decision: () => Effect.succeed(undefined),
      hasDecision: () => false,
      hat: () => input.hat,
      object: (slot, _schema, messages) => keep(slot, messages),
      decide: () => Effect.succeed(undefined),
      native: (slot, messages) => keep(slot, messages),
    }
    const exit = yield* Effect.exit(Effect.provideService(capability(input), ModelRouter, router))
    if (kept) return kept
    if (Exit.isSuccess(exit)) return { messages: [] }
    return yield* Effect.fail(
      new CapabilityError({
        capability: "prompt",
        code: "rejected",
        message: `${input.stage}: ${Exit.isFailure(exit) ? String(exit.cause) : "no document"}`,
      }),
    )
  })

/** The PromptCompiler: the narrate document for a request, and an off-stage stage's document for its input. No model
 *  is asked. */
export class PromptCompiler extends Context.Service<
  PromptCompiler,
  {
    readonly narrate: (request: NarratePromptRequest) => Effect.Effect<CompiledPrompt, CapabilityError>
    readonly offstage: (input: OffstageCompileInput) => Effect.Effect<CompiledOffstage, CapabilityError, never>
  }
>()("tavern/PromptCompiler") {
  static readonly live: PromptCompiler["Service"] = { narrate: narrateDocument, offstage: compileOffstageStage }
}

/** An off-stage stage's document; lookup and dream read the card's code in `sandbox` when one is given. */
export const offstagePrompt = (
  input: OffstageCompileInput,
  sandbox?: CodeSandbox["Service"],
): Promise<CompiledOffstage> =>
  Effect.runPromise(
    sandbox
      ? Effect.provideService(PromptCompiler.live.offstage(input), CodeSandbox, sandbox)
      : PromptCompiler.live.offstage(input),
  )
