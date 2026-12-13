// Shared types, constants, and routing predicates for Context Engine (Stage A).
import type { Model, Usage } from "@effect-tavern/provider"
import type { Card } from "../card.ts"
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
  readonly card: Card
  readonly compiledState: CompiledState
  readonly compiledLogic?: CompiledLogic
  readonly named: (text: string) => string
  readonly rules: () => readonly string[]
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

const explicitCodeMode = (card: Card): boolean | undefined =>
  typeof card.director === "object" ? card.director.codeMode : undefined

/** Auto-enable predicate for post-turn `record` Code Mode. */
export const shouldUseRecordCodeMode = ({
  compiledState,
  compiledLogic,
  card,
  model,
  hasSandbox,
}: {
  readonly compiledState: CompiledState
  readonly compiledLogic?: Pick<CompiledLogic, "hasNormalize">
  readonly card: Card
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  if (explicitCodeMode(card) === false) return false
  return compiledState.isComplex || Boolean(compiledLogic?.hasNormalize)
}

/** Auto-enable predicate for pre-turn `lookup + direct` and sleep `prepareNotebook` Code Mode. */
export const shouldUseDirectCodeMode = ({
  card,
  needDirect = true,
  catalog,
  model,
  hasSandbox,
}: {
  readonly card: Card
  readonly needDirect?: boolean
  readonly catalog?: Pick<Catalog, "complete">
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  const explicit = explicitCodeMode(card)
  if (explicit === false) return false
  if (!needDirect) return catalog?.complete === false
  return explicit === true || catalog?.complete === false
}
