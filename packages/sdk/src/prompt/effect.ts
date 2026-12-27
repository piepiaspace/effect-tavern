// The prompt compiler, the Effect face: the exact document a stage would send, with no model asked. Narrate's from a
// card and a history; any other stage's from that stage's own input.
import * as Compiler from "@effect-tavern/runtime/src/capabilities/compile-prompt.ts"
import type * as Narrate from "@effect-tavern/runtime/src/capabilities/narrate-request.ts"
import type * as Prompt from "@effect-tavern/runtime/src/capabilities/prompt.ts"
import { pure } from "../run.ts"

/** A card under the player's rows, the scene's state, the history and the line, and the wire it is compiled for. */
export type NarratePromptRequest = typeof Narrate.NarratePromptRequest.Encoded
export type CompiledPrompt = Prompt.CompiledPrompt
/** An off-stage stage and its own input. */
export type OffstageCompileInput = typeof Compiler.OffstageCompileInput.Encoded
export type CompiledOffstage = Compiler.CompiledOffstage

export const compileNarratePrompt = pure(Compiler.narrateCompiler)

/** Lookup, record and dream read the card's code in the sandbox, and send their Code Mode documents there, when one is
 *  given. */
export const compileOffstagePrompt = pure(Compiler.offstageCompiler)
