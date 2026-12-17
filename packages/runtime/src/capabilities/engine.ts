// The context engine over what a caller hands in: its history and its notes' bodies, read through the ports a story's
// engine reads its own through, and the code sandbox when the caller provides one.
import { Effect, Option } from "effect"
import { createContextEngine, type ContextEngineDeps } from "../context-engine/index.ts"
import { createMemoryEvidencePort } from "../context-engine/memory-port.ts"
import type { StoryContextPort } from "../context-engine/evidence.ts"
import type { Turn } from "../journal.ts"
import * as Log from "../log.ts"
import type { ObjectId } from "../storage.ts"
import { CodeSandbox } from "./env.ts"

/** Search and windows over `path`, and the bodies of the notes handed in. */
export const historyPort = (path: readonly Turn[], bodies: ReadonlyMap<ObjectId, string>): StoryContextPort => {
  const log = Log.of({ nodes: path, head: path.at(-1)?.id ?? null })
  return {
    ...createMemoryEvidencePort(() => log),
    readNoteBodies: (hashes) =>
      new Map(hashes.flatMap((h) => (bodies.has(h) ? [[h, bodies.get(h)!] as const] : []))),
  }
}

export const engineFor = (deps: Omit<ContextEngineDeps, "runCodeModeEffect">) =>
  Effect.map(Effect.serviceOption(CodeSandbox), (sandbox) =>
    createContextEngine({
      ...deps,
      ...(Option.isSome(sandbox) && { runCodeModeEffect: sandbox.value.runCodeMode }),
    }),
  )
