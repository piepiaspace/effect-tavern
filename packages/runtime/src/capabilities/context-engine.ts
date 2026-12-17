// StandaloneContextEngine: the memory capabilities over one MemoryStorePort, for an app that keeps its own history. Each
// reads what it needs from the store at a turn (the branch, the notes in force, their bodies), and consolidation writes
// its delta back to the store at the turn it read up to.
import { Effect } from "effect"
import { NodeId, ObjectId } from "../ids.ts"
import { DreamCapability, type DreamInput, type DreamResult } from "./dream.ts"
import type { CapabilityError, ModelRouter } from "./env.ts"
import { HandoffCapability, type HandoffInput, type HandoffOutput } from "./handoff.ts"
import { LookupCapability, type LookupInput, type LookupOutput } from "./lookup.ts"
import type { MemoryStorePort } from "./memory-store.ts"
import { notesJson, transcriptOf } from "./transcript.ts"

type Run<A> = Effect.Effect<A, CapabilityError, ModelRouter>

export interface StandaloneContextEngine {
  /** What the turn after `anchor` reads. */
  readonly retrieve: (anchor: number | null, input: Omit<LookupInput, "turns" | "notes">) => Run<LookupOutput>
  /** The handoff for the branch up to `anchor`. */
  readonly compact: (anchor: number, input?: Omit<HandoffInput, "turns">) => Run<HandoffOutput>
  /** The notes kept from the turns up to `anchor` not yet read, written to the store. */
  readonly consolidate: (anchor: number, input?: Omit<DreamInput, "turns" | "since" | "notes">) => Run<DreamResult>
}

export const standaloneContextEngine = (store: MemoryStorePort): StandaloneContextEngine => {
  const branch = (anchor: number | null) => store.readBranch(anchor === null ? null : NodeId.make(anchor))
  const notesAt = (anchor: number | null) => {
    const notes = store.readNotes(anchor === null ? null : NodeId.make(anchor))
    return notesJson(notes, store.readNoteBodies([...notes.values()].map((n) => n.bodyHash)))
  }
  return {
    retrieve: (anchor, input) =>
      Effect.suspend(() =>
        LookupCapability.live.execute({
          ...input,
          turns: branch(anchor).map(transcriptOf),
          notes: notesAt(anchor),
        }),
      ),
    compact: (anchor, input = {}) =>
      Effect.suspend(() => HandoffCapability.live.execute({ ...input, turns: branch(anchor).map(transcriptOf) })),
    consolidate: (anchor, input = {}) =>
      Effect.gen(function* () {
        const turns = branch(anchor)
        const since = turns.findLast((t) => t.dreamt)?.id
        const out = yield* DreamCapability.live.execute({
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
