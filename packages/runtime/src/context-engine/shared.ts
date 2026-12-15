// Shared types, constants, and routing predicates for Context Engine (Stage A).
import type { Model, Usage } from "@effect-tavern/provider"
import type { Catalog } from "../context.ts"
import { prose as proseOf, type Turn } from "../journal.ts"
import type { callsFor } from "../pipeline/calls.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { CompiledState } from "../state.ts"
import type { CompiledLogic } from "../state-check.ts"
import type { StoryContextPort } from "./evidence.ts"

export const RECORD_STATE_SNAPSHOT_MAX_BYTES = 16 * 1024

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export interface ContextEngineDeps {
  readonly compiledState: CompiledState
  readonly compiledLogic?: CompiledLogic
  readonly calls: ReturnType<typeof callsFor>
  readonly evidence: StoryContextPort
  readonly runCodeModeEffect?: RunCodeModeEffect
}

export interface DecideUsageAccumulator {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  calls: number
}

export const emptyDecideUsage = (): DecideUsageAccumulator => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  calls: 0,
})

export const decideUsageValue = (acc: DecideUsageAccumulator): Usage => ({
  input: acc.input,
  output: acc.output,
  cacheRead: acc.cacheRead,
  cacheWrite: acc.cacheWrite,
  ...(acc.reasoning ? { reasoning: acc.reasoning } : {}),
})

export const recentScenes = (path: readonly Turn[]) => {
  const scenes: { input: string; prose: string }[] = []
  for (let i = path.length - 1; i >= 0 && scenes.length < 5; i--) {
    const text = proseOf(path[i])
    if (text.trim()) scenes.push({ input: path[i].input.text, prose: text })
  }
  return scenes.reverse()
}

/** Auto-enable predicate for post-turn `record` Code Mode. */
export const shouldUseRecordCodeMode = ({
  compiledState,
  compiledLogic,
  model,
  hasSandbox,
}: {
  readonly compiledState: CompiledState
  readonly compiledLogic?: Pick<CompiledLogic, "hasNormalize">
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  return compiledState.isComplex || Boolean(compiledLogic?.hasNormalize)
}

/** Max dormant notes before pre-turn `lookup` escalates from single-shot `calls.obj` to QuickJS sandbox. */
export const LOOKUP_NOTES_FAST_MAX = 16

/** Auto-enable predicate for pre-turn `lookup` Code Mode: an incomplete catalog or many dormant notes. */
export const shouldUseLookupCodeMode = ({
  catalog,
  dormantNoteCount = 0,
  model,
  hasSandbox,
}: {
  readonly catalog?: Pick<Catalog, "complete">
  readonly dormantNoteCount?: number
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean =>
  hasSandbox && model.tools !== false && (catalog?.complete === false || dormantNoteCount > LOOKUP_NOTES_FAST_MAX)
