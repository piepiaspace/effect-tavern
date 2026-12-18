// The prompt compiler as plain calls: narrate's document at once in process, a promise of it from a tavern; an off-stage
// stage's document as a promise. Each throws (or rejects with) a `CapabilityError`.
import type { Tavern } from "../remote.ts"
import { promised, settled, type Cancel, type PureCall } from "../run.ts"
import * as E from "./effect.ts"
import type { CompiledOffstage, CompiledPrompt, NarratePromptRequest, OffstageCompileInput } from "./effect.ts"

export type { CompiledOffstage, CompiledPrompt, NarratePromptRequest, OffstageCompileInput } from "./effect.ts"

type OnTavern = { readonly tavern: Tavern } & Cancel

export function compileNarratePrompt(request: NarratePromptRequest & Omit<PureCall, "tavern">): CompiledPrompt
export function compileNarratePrompt(request: NarratePromptRequest & OnTavern): Promise<CompiledPrompt>
export function compileNarratePrompt(request: NarratePromptRequest & PureCall & Cancel) {
  return request.tavern ? promised(E.compileNarratePrompt(request), request) : settled(E.compileNarratePrompt(request))
}

/** An off-stage document is read off its stage's own run (stopped at its first model call), so it is a promise. */
export const compileOffstagePrompt = (input: OffstageCompileInput & PureCall & Cancel): Promise<CompiledOffstage> =>
  promised(E.compileOffstagePrompt(input), input)
