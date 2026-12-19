// High-cohesion Context Engine deep module facade (Stage A).
import { makePostTurn } from "./post-turn.ts"
import { makePrepareTurn, makeRecalled } from "./pre-turn.ts"
import type { ContextEngineDeps } from "./shared.ts"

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
  const { prepareMotifs, runDream } = makePostTurn(deps)
  return {
    prepareTurn: makePrepareTurn(deps),
    recalled: makeRecalled(deps),
    prepareMotifs,
    runDream,
    /** Where the story's history is searched and its notes' bodies read, and the code sandbox its Code Mode runs in. */
    evidence: deps.evidence,
    runCodeModeEffect: deps.runCodeModeEffect,
  }
}

export type ContextEngine = ReturnType<typeof createContextEngine>
