// Level 2, an outside app's memory: its own history in a memory store, consolidated into notes by its model, read back
// through the store, and carried across a save as JSON.
import {
  createContextEngine,
  inMemoryContextPort,
  type MemoryStoreJson,
  type TranscriptTurn,
} from "@effect-tavern/sdk/context"
import type { ModelLike } from "@effect-tavern/sdk"

export const keepNotes = async (history: readonly TranscriptTurn[], model: ModelLike) => {
  const store = inMemoryContextPort(history)
  const engine = createContextEngine({ port: store, model })
  const anchor = history.at(-1)!.id
  const kept = await engine.consolidate(anchor)
  return { store, kept, anchor }
}

export const reopen = (saved: MemoryStoreJson) => inMemoryContextPort(saved)
