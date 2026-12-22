// The context engine over what a caller hands in: its history and its notes' bodies, read through the ports a story's
// engine reads its own through, and the code sandbox when the caller provides one.
import { Effect, Option } from "effect"
import { createContextEngine, type ContextEngineDeps } from "../context-engine/index.ts"
import { createMemoryEvidencePort } from "../context-engine/memory-port.ts"
import type { StoryContextPort } from "../context-engine/evidence.ts"
import type { Notes } from "../context-engine/notes.ts"
import type { TurnSettler } from "../context-engine/stage-view.ts"
import type { Turn } from "../journal.ts"
import * as Log from "../log.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { ObjectId } from "../storage.ts"
import { CodeSandbox } from "./env.ts"
import { branchOf, notesOf, type NoteJson, type TranscriptTurn } from "./transcript.ts"

/** Search and windows over `path`, and the bodies of the notes handed in. */
export const historyPort = (path: readonly Turn[], bodies: ReadonlyMap<ObjectId, string>): StoryContextPort => {
  const log = Log.of({ nodes: path, head: path.at(-1)?.id ?? null })
  return {
    ...createMemoryEvidencePort(() => log),
    readNoteBodies: (hashes) => new Map(hashes.flatMap((h) => (bodies.has(h) ? [[h, bodies.get(h)!] as const] : []))),
  }
}

/** A history as a stage reads it: the branch, oldest first, the notes in force at its end, and where their bodies (and
 *  a story's search over all it holds) are read. A story hands in its own; an outside caller's turns and notes are read
 *  as one (`historyOf`). */
export interface History {
  readonly path: readonly Turn[]
  readonly notes: Notes
  readonly evidence: StoryContextPort
  readonly settleTurn?: TurnSettler
  /** The code sandbox a story's Code Mode runs in; an outside caller's is the `CodeSandbox` it provides. */
  readonly runCodeModeEffect?: RunCodeModeEffect
}

/** The history an outside caller hands in as JSON. */
export const historyOf = (turns: readonly TranscriptTurn[] = [], notes: readonly NoteJson[] = []): History => {
  const path = branchOf(turns)
  const kept = notesOf(notes)
  return { path, notes: kept.notes, evidence: historyPort(path, kept.bodies) }
}

export const engineFor = (deps: Omit<ContextEngineDeps, "runCodeModeEffect">) =>
  Effect.map(Effect.serviceOption(CodeSandbox), (sandbox) =>
    createContextEngine({
      ...deps,
      ...(Option.isSome(sandbox) && { runCodeModeEffect: sandbox.value.runCodeMode }),
    }),
  )
