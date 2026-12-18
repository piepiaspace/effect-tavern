// StandaloneContextEngine: the memory capabilities over one MemoryStorePort, for an app that keeps its own history. Each
// reads what it needs from the store at a turn (the branch, the notes in force, their bodies), and consolidation writes
// its delta back to the store at the turn it read up to. The capabilities' work is handed in: in process on the
// caller's models (each capability's `live`), or a tavern's over the wire (the SDK's remote), the port the same.
import { Effect } from "effect"
import { NodeId, ObjectId } from "../ids.ts"
import type { DreamInput, DreamResult } from "./dream.ts"
import type { CapabilityError } from "./env.ts"
import type { HandoffInput, HandoffOutput } from "./handoff.ts"
import type { LookupInput, LookupOutput } from "./lookup.ts"
import type { MemoryStorePort } from "./memory-store.ts"
import { notesJson, transcriptOf } from "./transcript.ts"

/** The three capabilities a context engine runs, wherever they run. */
export interface MemoryWork<R> {
  readonly lookup: (input: LookupInput) => Effect.Effect<LookupOutput, CapabilityError, R>
  readonly handoff: (input: HandoffInput) => Effect.Effect<HandoffOutput, CapabilityError, R>
  readonly dream: (input: DreamInput) => Effect.Effect<DreamResult, CapabilityError, R>
}

export interface StandaloneContextEngine<R> {
  /** What the turn after `anchor` reads. */
  readonly retrieve: (
    anchor: number | null,
    input: Omit<LookupInput, "turns" | "notes">,
  ) => Effect.Effect<LookupOutput, CapabilityError, R>
  /** The handoff for the branch up to `anchor`. */
  readonly compact: (
    anchor: number,
    input?: Omit<HandoffInput, "turns">,
  ) => Effect.Effect<HandoffOutput, CapabilityError, R>
  /** The notes kept from the turns up to `anchor` not yet read, written to the store. */
  readonly consolidate: (
    anchor: number,
    input?: Omit<DreamInput, "turns" | "since" | "notes">,
  ) => Effect.Effect<DreamResult, CapabilityError, R>
}

export const standaloneContextEngine = <R>(store: MemoryStorePort, work: MemoryWork<R>): StandaloneContextEngine<R> => {
  const branch = (anchor: number | null) => store.readBranch(anchor === null ? null : NodeId.make(anchor))
  const notesAt = (anchor: number | null) => {
    const notes = store.readNotes(anchor === null ? null : NodeId.make(anchor))
    return notesJson(notes, store.readNoteBodies([...notes.values()].map((n) => n.bodyHash)))
  }
  return {
    retrieve: (anchor, input) =>
      Effect.suspend(() => work.lookup({ ...input, turns: branch(anchor).map(transcriptOf), notes: notesAt(anchor) })),
    compact: (anchor, input = {}) =>
      Effect.suspend(() => work.handoff({ ...input, turns: branch(anchor).map(transcriptOf) })),
    consolidate: (anchor, input = {}) =>
      Effect.gen(function* () {
        const turns = branch(anchor)
        const since = turns.findLast((t) => t.dreamt)?.id
        const out = yield* work.dream({
          ...input,
          turns: turns.map(transcriptOf),
          ...(since !== undefined && { since }),
          notes: notesAt(anchor),
        })
        store.commitNotes(out.anchor, {
          ops: out.ops,
          bodies: new Map(Object.entries(out.bodies).map(([hash, body]) => [ObjectId.make(hash), body])),
        })
        return out
      }),
  }
}
