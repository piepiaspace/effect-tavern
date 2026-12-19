// StandaloneContextEngine: the memory capabilities over one MemoryStorePort, for an app that keeps its own history. Each
// reads what it needs from the store at a turn (the branch, the notes in force, their bodies, the last handoff), and
// writes back what it made at the turn it read up to: consolidation its note delta, compaction its handoff, which the
// next compaction reads on from (as a story's does: pipeline/stages/dreamer.ts). The capabilities' work is handed in: in
// process on the caller's models, or a tavern's over the wire (the SDK's remote), the port the same.
import { Effect } from "effect"
import { NodeId, ObjectId } from "../ids.ts"
import type { DreamInput, DreamResult } from "./dream.ts"
import type { CapabilityError } from "./env.ts"
import { handoffWindow, type HandoffInput, type HandoffOutput } from "./handoff.ts"
import type { LookupInput, LookupOutput } from "./lookup.ts"
import type { Awaitable, MemoryStorePort } from "./memory-store.ts"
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
  /** The handoff of the branch up to `anchor`, read on from the branch's last one and written to the store. */
  readonly compact: (
    anchor: number,
    input?: Omit<HandoffInput, "turns" | "priorHandoff">,
  ) => Effect.Effect<HandoffOutput, CapabilityError, R>
  /** The notes kept from the turns up to `anchor` not yet read, written to the store. */
  readonly consolidate: (
    anchor: number,
    input?: Omit<DreamInput, "turns" | "since" | "notes">,
  ) => Effect.Effect<DreamResult, CapabilityError, R>
}

/** What the store answers, at once or when its promise settles; a store that fails is the app's own fault (a defect). */
const read = <A>(f: () => Awaitable<A>): Effect.Effect<A> =>
  Effect.suspend(() => {
    const out = f()
    return typeof out === "object" && out !== null && "then" in out && typeof out.then === "function"
      ? Effect.promise(() => Promise.resolve(out))
      : Effect.succeed(out as A)
  })

export const standaloneContextEngine = <R>(store: MemoryStorePort, work: MemoryWork<R>): StandaloneContextEngine<R> => {
  const at = (anchor: number | null) => (anchor === null ? null : NodeId.make(anchor))
  const branch = (anchor: number | null) => read(() => store.readBranch(at(anchor)))
  const notesAt = (anchor: number | null) =>
    Effect.gen(function* () {
      const notes = yield* read(() => store.readNotes(at(anchor)))
      const bodies = yield* read(() => store.readNoteBodies([...notes.values()].map((n) => n.bodyHash)))
      return notesJson(notes, bodies)
    })
  return {
    retrieve: (anchor, input) =>
      Effect.gen(function* () {
        const turns = yield* branch(anchor)
        return yield* work.lookup({ ...input, turns: turns.map(transcriptOf), notes: yield* notesAt(anchor) })
      }),
    compact: (anchor, input = {}) =>
      Effect.gen(function* () {
        const turns = yield* branch(anchor)
        const out = yield* work.handoff({ ...input, ...handoffWindow(turns) })
        yield* read(() => store.commitHandoff(NodeId.make(anchor), out.handoff))
        return out
      }),
    consolidate: (anchor, input = {}) =>
      Effect.gen(function* () {
        const turns = yield* branch(anchor)
        const since = turns.findLast((t) => t.dreamt)?.id
        const out = yield* work.dream({
          ...input,
          turns: turns.map(transcriptOf),
          ...(since !== undefined && { since }),
          notes: yield* notesAt(anchor),
        })
        yield* read(() =>
          store.commitNotes(out.anchor, {
            ops: out.ops,
            bodies: new Map(Object.entries(out.bodies).map(([hash, body]) => [ObjectId.make(hash), body])),
          }),
        )
        return out
      }),
  }
}
