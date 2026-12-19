// The prompt compiler as plain calls: a stage's document at once in process, a promise of it from a tavern. Each throws
// (or rejects with) a `CapabilityError`.
import { plainPure } from "../run.ts"
import * as E from "./effect.ts"
import type { CompiledOffstage, CompiledPrompt, NarratePromptRequest, OffstageCompileInput } from "./effect.ts"

export type { CompiledOffstage, CompiledPrompt, NarratePromptRequest, OffstageCompileInput } from "./effect.ts"

export const compileNarratePrompt = plainPure<NarratePromptRequest, CompiledPrompt>(E.compileNarratePrompt)
export const compileOffstagePrompt = plainPure<OffstageCompileInput, CompiledOffstage>(E.compileOffstagePrompt)
