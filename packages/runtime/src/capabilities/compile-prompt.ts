// The prompt compiler: the exact document a stage would send, with no model asked. Narrate's from its request; an
// off-stage stage's from a stage name and that stage's own input, through the document function the stage itself
// sends (each capability's), so the two cannot drift. No decision model is bound, so the document is the one a caller
// with none would send (lookup's choice of what to read, polish over its lexicon and echo hits); in agent mode, a
// sandbox adds a host reference to lookup, record and dream. A divert asks only the decision
// model and has no document of its own.
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Option, Schema } from "effect"
import { Hat } from "../fragment.ts"
import { ECHO_MIN_TURNS } from "../polish.ts"
import { Rejected, toRejected } from "../rejected.ts"
import type { ExecutionMode } from "../plan.ts"
import { compilingRoles, RolesInput, storyInvocation, type StoryWork } from "../story-agents.ts"
import { theaterInputPhase } from "../theater.ts"
import type { MessageTrace, OmittedItem } from "../trace.ts"
import { DreamInput, dreamDocument, dreamOpening } from "./dream.ts"
import { CapabilityError, CodeSandbox } from "./env.ts"
import { compileLookup, lookupPlan, LookupInput } from "./lookup.ts"
import { codeTargets, planPolish, polishDocument, PolishInput } from "./polish.ts"
import { narrateDocument, NarratePromptRequest } from "./narrate-request.ts"
import { workFacts, type CompiledWork, type DocumentProjection, type PromptDocument } from "./prompt.ts"
import { compiledOf, recordDocument, RecordInput } from "./record.ts"
import { productRole, theaterCall, TheaterInput } from "./theater.ts"

/** The model the document is for: its hat (worn whatever the work's own is), and what of its connection shapes the document (its format and
 *  prefill support). */
export const OffstageWire = Schema.Struct({
  format: Schema.optionalKey(Schema.Literals(["anthropic", "openai-compatible", "gemini"])),
  model: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Boolean),
  prefill: Schema.optionalKey(Schema.Boolean),
  reasoningBack: Schema.optionalKey(Schema.Boolean),
})
const ForModel = {
  /** Whose roles the stage is run by: the player's settings and the card's companions; the tavern's own when compiled
   *  in one. */
  roles: Schema.optionalKey(RolesInput),
  hat: Schema.optionalKey(Hat),
  wire: Schema.optionalKey(OffstageWire),
}

export const OffstageCompileInput = Schema.Union([
  Schema.Struct({ stage: Schema.Literal("lookup"), input: LookupInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("polish"), input: PolishInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("record"), input: RecordInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("theater"), input: TheaterInput, ...ForModel }),
  Schema.Struct({ stage: Schema.Literal("dream"), input: DreamInput, ...ForModel }),
])
export type OffstageCompileInput = typeof OffstageCompileInput.Type

export interface CompiledOffstage extends Partial<CompiledWork> {
  readonly slot?: string
  readonly messages: readonly Message[]
  readonly traces?: readonly MessageTrace[]
  readonly omitted?: readonly OmittedItem[]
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
    }
    const service = yield* Effect.serviceOption(CodeSandbox)
    const sandbox = Option.isSome(service)
    const work = input.stage === "theater" ? "product" : input.stage
    const roles = yield* compilingRoles(input.roles)
    const role = input.stage === "theater" ? yield* productRole(input.input, roles) : undefined
    const inputPhase = input.stage === "theater" ? theaterInputPhase(input.input.theater) : undefined
    const prepared = (of: StoryWork, execution?: ExecutionMode) =>
      Effect.try({
        try: () =>
          storyInvocation(roles, of, model, { execution, sandbox, inputPhase, role, hat: input.hat }).invocation,
        catch: toRejected,
      })
    const opening = input.stage === "dream" ? yield* dreamOpening(input.input) : undefined
    const own = yield* prepared(work, opening ? opening.execution : input.input.execution)
    // a dream over more notes than one request can show opens on another work, with settings of its own
    const first = opening?.first(own.execution === "agent") ?? work
    const invocation = first === work ? own : yield* prepared(first)
    const { execution, capabilities } = invocation
    const codeMode = capabilities.has("sandbox")
    const on = (
      slot: string,
      document: (model: Model, invocation: DocumentProjection) => PromptDocument,
    ): CompiledOffstage => {
      const built = document(model, invocation)
      return "messages" in built
        ? {
            slot,
            messages: built.messages,
            traces: built.traces,
            omitted: built.omitted,
            ...workFacts(invocation),
          }
        : { slot, messages: built, ...workFacts(invocation) }
    }
    switch (input.stage) {
      case "lookup": {
        const read = yield* compileLookup({ ...input.input, execution })
        const call = lookupPlan(read, codeMode)
        return call.document ? on("lookup", call.document) : skip(call.skipped)
      }
      case "polish": {
        const polish = { ...input.input, execution }
        const plan = planPolish(polish, false)
        const targets = plan.idle ? [] : codeTargets(polish, plan)
        if (targets.length) return on("polish", polishDocument(polish, plan, targets))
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
        const record = { ...input.input, execution }
        if (compiledOf(record.stateSpec).isEmpty) return skip("The state declares no fields.")
        return on("record", recordDocument(record, codeMode, capabilities))
      }
      case "theater": {
        const call = yield* Effect.try({
          try: () => theaterCall({ ...input.input, execution }),
          catch: toRejected,
        })
        return call.document ? on("record", call.document(execution === "agent")) : skip(call.skipped)
      }
      case "dream": {
        const document = yield* dreamDocument({ ...input.input, execution }, codeMode)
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
