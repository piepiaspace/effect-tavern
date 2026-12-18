// The prompt compiler, the Effect face: the exact document a stage would send, with no model asked. Narrate's from a
// card and a history; any other stage's from that stage's own input.
import * as Compiler from "@effect-tavern/runtime/src/capabilities/compiler.ts"
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as Prompt from "@effect-tavern/runtime/src/capabilities/prompt.ts"
import type { Effect } from "effect"
import { pure, type PureCall } from "../run.ts"

/** A card under the player's rows, the scene's state, the history and the line, and the wire it is compiled for. */
export type NarratePromptRequest = typeof Prompt.NarratePromptRequest.Encoded
export type CompiledPrompt = Prompt.CompiledPrompt
/** An off-stage stage and its own input. */
export type OffstageCompileInput = typeof Compiler.OffstageCompileInput.Encoded
export type CompiledOffstage = Compiler.CompiledOffstage

export const compileNarratePrompt = (
  request: NarratePromptRequest & PureCall,
): Effect.Effect<CompiledPrompt, CapabilityError> =>
  pure("prompt/narrate", Prompt.NarratePromptRequest, request, Compiler.PromptCompiler.live.narrate)

/** Lookup and dream read the card's code in the sandbox, when one is given. */
export const compileOffstagePrompt = (
  input: OffstageCompileInput & PureCall,
): Effect.Effect<CompiledOffstage, CapabilityError> =>
  pure("prompt/offstage", Compiler.OffstageCompileInput, input, Compiler.PromptCompiler.live.offstage)
