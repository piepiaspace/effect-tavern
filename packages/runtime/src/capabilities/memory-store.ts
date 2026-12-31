// MemoryStorePort: where an app's history keeps its memory, read and written through one port by the standalone context
// engine (context-engine.ts). It reads the branch to a turn, the notes in force there and their bodies; it writes a note
// delta at a turn with the bodies it names, in one write. Each may answer at once or as a promise (an app's IndexedDB,
// its own database). In memory or as JSON here (`createMemoryStore`), or the app's own. A story keeps its memory in its
// own log (pipeline/story.ts): the same nodes, the same note deltas.
import { Schema } from "effect"
import type { ChronicleEntry } from "../context-engine/chronicle.ts"
import { makeNoteFold, mergeNoteOps, type NoteDeltaOp, type Notes } from "../context-engine/notes.ts"
import { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import * as Log from "../log.ts"
import { ObjectId } from "../storage.ts"
import { stripUndefined } from "./env.ts"
import { branchOf, NoteOpJson, transcriptOf, TranscriptTurn, turnOf } from "./transcript.ts"

/** What a consolidation keeps: the ops on the notes, the bodies their upserts name by hash, and optional chronicle. */
export interface NoteDelta {
  readonly ops: readonly NoteDeltaOp[]
  readonly bodies: ReadonlyMap<string, string>
  readonly chronicle?: readonly ChronicleEntry[]
}

/** A value at once, or a promise of it. */
export type Awaitable<A> = A | PromiseLike<A>

/** One holder at a time: an app's history is read and written by one engine, never two at once. */
export interface MemoryStorePort {
  /** The branch from the root to `anchor`, oldest first, each turn with what was kept on it (its note delta,
   *  `dreamt`); none at null. */
  readonly readBranch: (anchor: number | null) => Awaitable<readonly Turn[]>
  /** The notes in force at `anchor`: every delta kept on its branch, folded. */
  readonly readNotes: (anchor: number | null) => Awaitable<Notes>
  readonly readNoteBodies: (hashes: readonly string[]) => Awaitable<ReadonlyMap<string, string>>
  /** The delta kept at `anchor` with its bodies, in one write; the branch up to `anchor` is then read (`dreamt`). */
  readonly commitNotes: (anchor: number, delta: NoteDelta) => Awaitable<void>
}

/** A kept turn: the turn, the one it follows, the note changes kept on it, and whether a dream has read up to it. */
export const MemoryNode = Schema.Struct({
  ...TranscriptTurn.fields,
  parent: Schema.NullOr(Schema.Int),
  noteOps: Schema.optionalKey(Schema.Array(NoteOpJson)),
  dreamt: Schema.optionalKey(Schema.Literal(true)),
})
export type MemoryNode = typeof MemoryNode.Type

const nodeOf = (n: MemoryNode): Turn => ({
  ...turnOf(n, n.parent),
  ...(n.noteOps?.length && { noteOps: n.noteOps }),
  ...(n.dreamt && { dreamt: true as const }),
})
const memoryNodeOf = (t: Turn): MemoryNode => ({
  ...transcriptOf(t),
  parent: t.parent,
  ...(t.noteOps?.length && { noteOps: [...t.noteOps] }),
  ...(t.dreamt && { dreamt: true as const }),
})

/** A memory store as JSON: the history's nodes with what was kept on them, and the note bodies by hash. */
export const MemoryStoreJson = Schema.Struct({
  nodes: Schema.Array(MemoryNode),
  head: Schema.NullOr(Schema.Int),
  next: Schema.Int,
  bodies: Schema.Record(Schema.String, Schema.String),
})
export type MemoryStoreJson = typeof MemoryStoreJson.Encoded

/** A store held in memory: each read and write answers at once. */
export interface MemoryStore extends MemoryStorePort {
  readonly readBranch: (anchor: number | null) => readonly Turn[]
  readonly readNotes: (anchor: number | null) => Notes
  readonly readNoteBodies: (hashes: readonly string[]) => ReadonlyMap<string, string>
  readonly commitNotes: (anchor: number, delta: NoteDelta) => void
  /** A turn the outside history went on with; it becomes the newest. Its id must be greater than every kept one. */
  readonly append: (turn: TranscriptTurn) => void
  readonly toJSON: () => MemoryStoreJson
}

const decodeTurn = Schema.decodeUnknownSync(TranscriptTurn)
const decodeTurns = Schema.decodeUnknownSync(Schema.Array(TranscriptTurn))
const decodeSaved = Schema.decodeUnknownSync(MemoryStoreJson)

/** A memory store held in memory, over a history an outside app keeps (`turns`, one branch) or one saved as JSON;
 *  either is decoded, and refused when it is not what it says. */
export const createMemoryStore = (from: readonly TranscriptTurn[] | MemoryStoreJson = []): MemoryStore => {
  const clean = stripUndefined(from)
  const saved = Array.isArray(clean) ? undefined : decodeSaved(clean)
  const nodes = saved ? saved.nodes.map(nodeOf) : branchOf(decodeTurns(clean))
  let snapshot: Log.Snapshot<Turn> = {
    nodes,
    head: saved ? (saved.head === null ? null : NodeId.make(saved.head)) : (nodes.at(-1)?.id ?? null),
    ...(saved && { next: NodeId.make(saved.next) }),
  }
  const bodies = new Map<string, string>(
    saved ? Object.entries(saved.bodies).map(([hash, body]) => [ObjectId.make(hash), body] as const) : [],
  )
  const fold = makeNoteFold()
  const current = () => Log.of(snapshot)
  const at = (anchor: number | null): NodeId | null => (anchor === null ? null : NodeId.make(anchor))
  const amend = (anchor: number, patch: (node: Turn) => Partial<Turn>) => {
    const id = NodeId.make(anchor)
    const log = current()
    snapshot = Log.snapshot(Log.amend(log, id, patch(Log.get(log, id)))[0])
  }
  const port: Omit<MemoryStore, "append" | "toJSON"> = {
    readBranch: (anchor) => Log.chain(current(), at(anchor)),
    readNotes: (anchor) => fold(Log.chain(current(), at(anchor))),
    readNoteBodies: (hashes) => new Map(hashes.flatMap((h) => (bodies.has(h) ? [[h, bodies.get(h)!] as const] : []))),
    commitNotes: (anchor, delta) => {
      amend(anchor, (node) => ({
        ...(delta.ops.length && { noteOps: mergeNoteOps(node.noteOps, delta.ops) }),
        ...(delta.chronicle?.length && { chronicle: delta.chronicle }),
        dreamt: true,
      }))
      for (const [hash, body] of delta.bodies) bodies.set(ObjectId.make(hash), body)
    },
  }
  return {
    ...port,
    append: (turn) => {
      const decoded = decodeTurn(stripUndefined(turn))
      const log = Log.of(snapshot)
      if (decoded.id < log.next) throw new Error(`turn ${decoded.id}: ids go on from ${log.next}`)
      const [node] = branchOf([decoded])
      snapshot = Log.snapshot(Log.apply(log, { node: { ...node, parent: log.head }, head: node.id }))
    },
    toJSON: () => ({
      nodes: snapshot.nodes.map(memoryNodeOf),
      head: snapshot.head,
      next: Log.of(snapshot).next,
      bodies: Object.fromEntries(bodies),
    }),
  }
}
