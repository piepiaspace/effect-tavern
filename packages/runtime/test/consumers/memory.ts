// An outside app's memory: its own history in a memory store, consolidated into notes by a scripted model, read back
// through the store, and carried across a save as JSON.
import { Effect } from "effect"
import { fake } from "@effect-tavern/provider/src/fake.ts"
import { standaloneContextEngine } from "../../src/capabilities/context-engine.ts"
import { createMemoryStore, type MemoryStoreJson } from "../../src/capabilities/memory-store.ts"
import { routed } from "../../src/capabilities/router.ts"
import type { TranscriptTurn } from "../../src/capabilities/transcript.ts"

export const keepNotes = async (
  history: readonly TranscriptTurn[],
  note: { key: string; summary: string; body: string; turnRefs: number[] },
) => {
  const store = createMemoryStore(history)
  const engine = standaloneContextEngine(store)
  const anchor = history.at(-1)!.id
  const kept = await Effect.runPromise(
    routed(engine.consolidate(anchor), { model: fake(() => ({ text: JSON.stringify({ notes: [note] }) })) }),
  )
  return { store, kept, anchor }
}

export const reopen = (saved: MemoryStoreJson) => createMemoryStore(saved)
