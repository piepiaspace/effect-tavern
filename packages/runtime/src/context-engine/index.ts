// High-cohesion Context Engine deep module facade (Stage A).
import { makePostTurn } from "./post-turn.ts"
import { lookupStageDocument, makePrepareTurn, makeRecalled } from "./pre-turn.ts"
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
  const { prepareMotifs, runDream, dreamDocument } = makePostTurn(deps)
  return {
    prepareTurn: makePrepareTurn(deps),
    /** The document the turn's lookup sends when no decision model settles it first; none when it asks no model. */
    lookupDocument: lookupStageDocument(deps),
    recalled: makeRecalled(deps),
    prepareMotifs,
    runDream,
    /** The first document a dream sends. */
    dreamDocument,
    /** Where the story's history is searched and its notes' bodies read, and the code sandbox its Code Mode runs in. */
    evidence: deps.evidence,
    runCodeModeEffect: deps.runCodeModeEffect,
  }
}

export type ContextEngine = ReturnType<typeof createContextEngine>
