// Shared types and routing predicates for Context Engine (Stage A).
import type { Model } from "@effect-tavern/provider"
import type { Card } from "../card.ts"
import type { Catalog } from "../context.ts"
import type { callsFor } from "../pipeline/calls.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { CompiledState } from "../state.ts"
import type { StoryEvidencePort } from "./evidence.ts"

export interface ContextEngineDeps {
  readonly card: Card
  readonly compiledState: CompiledState
  readonly named: (text: string) => string
  readonly rules: () => readonly string[]
  readonly calls: ReturnType<typeof callsFor>
  readonly evidence: StoryEvidencePort
  readonly runCodeModeEffect?: RunCodeModeEffect
}

const explicitCodeMode = (card: Card): boolean | undefined =>
  typeof card.director === "object" ? card.director.codeMode : undefined

/** Auto-enable predicate for post-turn `record` Code Mode. */
export const shouldUseRecordCodeMode = ({
  compiledState,
  card,
  model,
  hasSandbox,
}: {
  readonly compiledState: CompiledState
  readonly card: Card
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  const explicit = explicitCodeMode(card)
  if (explicit === false) return false
  return explicit === true || compiledState.isComplex || Boolean(card.logic)
}

/** Auto-enable predicate for pre-turn `lookup + direct` and sleep `prepareNotebook` Code Mode. */
export const shouldUseDirectCodeMode = ({
  card,
  catalog,
  hasReadableSections,
  model,
  hasSandbox,
}: {
  readonly card: Card
  readonly catalog?: Pick<Catalog, "complete">
  readonly hasReadableSections?: boolean
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  const explicit = explicitCodeMode(card)
  if (explicit === false) return false
  return explicit === true || Boolean(card.logic) || catalog?.complete === false || Boolean(hasReadableSections)
}
