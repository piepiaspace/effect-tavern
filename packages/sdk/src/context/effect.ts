// Context, the Effect face: what a turn reads (lookup) and the notes kept from the turns since the last (dream), each
// over a history the caller gives; and the context engine that runs the same two over a store the caller keeps
// (`MemoryStorePort`: in memory, as JSON, or its own), on the caller's models or a tavern's.
import { standaloneContextEngine } from "@effect-tavern/runtime/src/capabilities/context-engine.ts"
import * as Dream from "@effect-tavern/runtime/src/capabilities/dream.ts"
import * as Lookup from "@effect-tavern/runtime/src/capabilities/lookup.ts"
import {
  createMemoryStore,
  type MemoryStoreJson,
  type MemoryStorePort,
} from "@effect-tavern/runtime/src/capabilities/memory-store.ts"
import type { TranscriptTurn } from "@effect-tavern/runtime/src/capabilities/transcript.ts"
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { Effect } from "effect"
import { asking, type ModelCall } from "../asking.ts"

export type {
  MemoryStore,
  MemoryStoreJson,
  MemoryStorePort,
} from "@effect-tavern/runtime/src/capabilities/memory-store.ts"
export type { NoteJson, TranscriptTurn } from "@effect-tavern/runtime/src/capabilities/transcript.ts"

/** A card, the history the turn follows and the notes in force, and the player's line. */
export type LookupInput = typeof Lookup.LookupInput.Encoded
export type LookupOutput = Lookup.LookupOutput
/** The branch, the last turn the notes cover and the notes in force there. */
export type DreamInput = typeof Dream.DreamInput.Encoded
export type DreamResult = Dream.DreamResult

export const lookup = asking(Lookup.lookupDoor)
export const consolidateDream = asking(Dream.dreamDoor)

/** A store held in memory over a history the app keeps (one branch of turns, oldest first) or one saved as JSON
 *  (`toJSON`); it is refused when it is not what it says. One holder at a time. */
export const inMemoryContextPort = (from?: readonly TranscriptTurn[] | MemoryStoreJson) => createMemoryStore(from)

/** The memory capabilities over a store the app keeps: what the turn after `anchor` reads, and the notes its turns
 *  teach, written back to the store. */
export interface ContextEngine {
  readonly retrieve: (
    anchor: number | null,
    input: Omit<LookupInput, "turns" | "notes">,
  ) => Effect.Effect<LookupOutput, CapabilityError>
  readonly consolidate: (
    anchor: number,
    input?: Omit<DreamInput, "turns" | "since" | "notes">,
  ) => Effect.Effect<DreamResult, CapabilityError>
}

/** The two over `port`, each the same call as `lookup` and `consolidateDream`, wherever `model` says they run. */
export const createContextEngine = ({ port, ...on }: ModelCall & { readonly port: MemoryStorePort }): ContextEngine =>
  standaloneContextEngine(port, {
    lookup: (input) => lookup({ ...input, ...on }),
    dream: (input) => consolidateDream({ ...input, ...on }),
  }) as unknown as ContextEngine
