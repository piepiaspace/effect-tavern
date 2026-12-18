// High-cohesion Context Engine deep module facade (Stage A).
import type { Model } from "@effect-tavern/provider"
import { makePostTurn } from "./post-turn.ts"
import { makePrepareTurn, makeRecalled } from "./pre-turn.ts"
import { shouldUseRecordCodeMode, type ContextEngineDeps } from "./shared.ts"

export * from "./dream.ts"
export * from "./evidence.ts"
export * from "./host.ts"
export * from "./memory-port.ts"
export * from "./notes-host.ts"
export * from "./notes.ts"
export * from "./post-turn.ts"
export * from "./pre-turn.ts"
export * from "./sandbox-session.ts"
export * from "./shared.ts"

export const createContextEngine = (deps: ContextEngineDeps) => {
  const { compiledState, compiledLogic, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const prepareTurn = makePrepareTurn(deps)
  const { prepareMotifs, runDream, runRecordCodeMode } = makePostTurn(deps)

  return {
    prepareTurn,
    recalled: makeRecalled(deps),
    prepareMotifs,
    runDream,
    runRecordCodeMode,
    hasSandbox,
    shouldUseRecordCodeMode: (model: Pick<Model, "tools">) =>
      shouldUseRecordCodeMode({ compiledState, compiledLogic, model, hasSandbox }),
  }
}

export type ContextEngine = ReturnType<typeof createContextEngine>
