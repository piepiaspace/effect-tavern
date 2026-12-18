// Context, the Effect face: what a turn reads (lookup), a handoff of turns leaving the narrator's view, notes kept from
// the turns since the last (dream), each over a history handed in; and the context engine that runs the same three over
// a store the caller keeps (`MemoryStorePort`: in memory, as JSON, or its own), on the caller's models or a tavern's.
import { standaloneContextEngine } from "@effect-tavern/runtime/src/capabilities/context-engine.ts"
import * as Dream from "@effect-tavern/runtime/src/capabilities/dream.ts"
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import * as Handoff from "@effect-tavern/runtime/src/capabilities/handoff.ts"
import * as Lookup from "@effect-tavern/runtime/src/capabilities/lookup.ts"
import {
  createMemoryStore,
  type MemoryStoreJson,
  type MemoryStorePort,
} from "@effect-tavern/runtime/src/capabilities/memory-store.ts"
import type { TranscriptTurn } from "@effect-tavern/runtime/src/capabilities/transcript.ts"
import type { Effect } from "effect"
import { asking, type ModelCall } from "../run.ts"

export type {
  MemoryStore,
  MemoryStoreJson,
  MemoryStorePort,
} from "@effect-tavern/runtime/src/capabilities/memory-store.ts"
export type { NoteJson, TranscriptTurn } from "@effect-tavern/runtime/src/capabilities/transcript.ts"

/** A card, the history the turn follows and the notes in force, and the player's line. */
export type LookupInput = typeof Lookup.LookupInput.Encoded
export type LookupOutput = Lookup.LookupOutput
/** The window's turns and the handoff that already covers what came before. */
export type HandoffInput = typeof Handoff.HandoffInput.Encoded
export type HandoffOutput = Handoff.HandoffOutput
/** The branch, the last turn the notes cover and the notes in force there. */
export type DreamInput = typeof Dream.DreamInput.Encoded
export type DreamResult = Dream.DreamResult

export const lookup = (input: LookupInput & ModelCall): Effect.Effect<LookupOutput, CapabilityError> =>
  asking("lookup", Lookup.LookupInput, input, Lookup.LookupCapability.live.execute)

export const compactHandoff = (input: HandoffInput & ModelCall): Effect.Effect<HandoffOutput, CapabilityError> =>
  asking("handoff", Handoff.HandoffInput, input, Handoff.HandoffCapability.live.execute)

export const consolidateDream = (input: DreamInput & ModelCall): Effect.Effect<DreamResult, CapabilityError> =>
  asking("dream", Dream.DreamInput, input, Dream.DreamCapability.live.execute)

/** A store held in memory over a history the app keeps (one branch of turns, oldest first) or one saved as JSON
 *  (`toJSON`); it is refused when it is not what it says. One holder at a time. */
export const inMemoryContextPort = (from?: readonly TranscriptTurn[] | MemoryStoreJson) => createMemoryStore(from)

/** The memory capabilities over a store the app keeps: what the turn after `anchor` reads, the handoff of the branch up
 *  to it, and the notes its turns teach, written back to the store. */
export interface ContextEngine {
  readonly retrieve: (
    anchor: number | null,
    input: Omit<LookupInput, "turns" | "notes">,
  ) => Effect.Effect<LookupOutput, CapabilityError>
  readonly compact: (
    anchor: number,
    input?: Omit<HandoffInput, "turns">,
  ) => Effect.Effect<HandoffOutput, CapabilityError>
  readonly consolidate: (
    anchor: number,
    input?: Omit<DreamInput, "turns" | "since" | "notes">,
  ) => Effect.Effect<DreamResult, CapabilityError>
}

/** The three over `port`, each the same call as `lookup`, `compactHandoff` and `consolidateDream`, wherever `model`
 *  says they run. */
export const createContextEngine = ({ port, ...on }: ModelCall & { readonly port: MemoryStorePort }): ContextEngine =>
  standaloneContextEngine(port, {
    lookup: (input) => lookup({ ...input, ...on }),
    handoff: (input) => compactHandoff({ ...input, ...on }),
    dream: (input) => consolidateDream({ ...input, ...on }),
  }) as unknown as ContextEngine
