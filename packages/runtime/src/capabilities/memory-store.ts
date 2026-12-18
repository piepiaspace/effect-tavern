// MemoryStorePort: where a history's memory lives, read and written through one port. It reads the history (the branch
// to a turn, search and windows over it), the notes in force at a turn and their bodies; it writes a note delta at a
// turn with the bodies it names, in one write. Over any log store (log.ts `Store`): in memory, as JSON, or a story's
// SQLite rows (packages/server sqlite-memory.ts).
import { Schema } from "effect"
import { createMemoryContextPort } from "../context-engine/memory-port.ts"
import type { StoryContextPort } from "../context-engine/evidence.ts"
import { makeNoteFold, mergeNoteOps, type NoteDeltaOp, type Notes } from "../context-engine/notes.ts"
import { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import * as Log from "../log.ts"
import type { Filed } from "../session.ts"
import { ObjectId } from "../storage.ts"
import { branchOf, NoteOpJson, transcriptOf, TranscriptTurn, turnOf } from "./transcript.ts"

/** What a consolidation keeps: the ops on the notes, and the bodies their upserts name by hash. */
export interface NoteDelta {
  readonly ops: readonly NoteDeltaOp[]
  readonly bodies: ReadonlyMap<ObjectId, string>
}

/** A story has one holder at a time: the store gives a story to one live process (or one session in it), never two at
 *  once. Opening a story turns a node left `pending` into `failed` (pipeline/story.ts), which is sound only because no
 *  other holder can be running that node's turn; a store shared by two live holders breaks it. */
export interface MemoryStorePort extends StoryContextPort {
  /** The branch from the root to `anchor`, oldest first; none at null. */
  readonly readBranch: (anchor: NodeId | null) => readonly Turn[]
  /** The notes in force at `anchor`: every delta kept on its branch, folded. */
  readonly readNotes: (anchor: NodeId | null) => Notes
  /** The delta kept at `anchor` with its bodies, in one write; the branch up to `anchor` is then read (`dreamt`). */
  readonly commitNotes: (anchor: NodeId, delta: NoteDelta) => void
}

/** The port over a log store and the reads beside it: what the store holds is what the port reads back. */
export const logMemoryStore = (store: Log.Store<Turn, Filed>, reads: StoryContextPort): MemoryStorePort => {
  const fold = makeNoteFold()
  const current = () => Log.of(store.read())
  return {
    ...reads,
    readBranch: (anchor) => Log.chain(current(), anchor),
    readNotes: (anchor) => fold(Log.chain(current(), anchor)),
    commitNotes: (anchor, { ops, bodies }) => {
      const log = current()
      const [next, change] = Log.amend(log, anchor, {
        ...(ops.length && { noteOps: mergeNoteOps(Log.get(log, anchor).noteOps, ops) }),
        dreamt: true,
      })
      store.write(change, next, { node: anchor, calls: [], bodies })
    },
  }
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
export type MemoryStoreJson = typeof MemoryStoreJson.Type

export interface MemoryStore extends MemoryStorePort {
  /** A turn the outside history went on with; it becomes the newest. Its id must be greater than every kept one. */
  readonly append: (turn: TranscriptTurn) => void
  readonly toJSON: () => MemoryStoreJson
}

const decodeTurns = Schema.decodeUnknownSync(Schema.Array(TranscriptTurn))
const decodeSaved = Schema.decodeUnknownSync(MemoryStoreJson)

/** A memory store held in memory, over a history an outside app keeps (`turns`, one branch) or one saved as JSON;
 *  either is decoded, and refused when it is not what it says. */
export const createMemoryStore = (from: readonly TranscriptTurn[] | MemoryStoreJson = []): MemoryStore => {
  const saved = Array.isArray(from) ? undefined : decodeSaved(from)
  const nodes = saved ? saved.nodes.map(nodeOf) : branchOf(decodeTurns(from))
  let snapshot: Log.Snapshot<Turn> = {
    nodes,
    head: saved ? (saved.head === null ? null : NodeId.make(saved.head)) : (nodes.at(-1)?.id ?? null),
    ...(saved && { next: NodeId.make(saved.next) }),
  }
  const bodies = new Map<ObjectId, string>(
    saved ? Object.entries(saved.bodies).map(([hash, body]) => [ObjectId.make(hash), body] as const) : [],
  )
  const store: Log.Store<Turn, Filed> = {
    read: () => snapshot,
    write: (_change, log, filed) => {
      snapshot = Log.snapshot(log)
      for (const [hash, body] of filed?.bodies ?? []) bodies.set(hash, body)
    },
  }
  const port = logMemoryStore(
    store,
    createMemoryContextPort(() => Log.of(snapshot), bodies),
  )
  return {
    ...port,
    append: (turn) => {
      const log = Log.of(snapshot)
      if (turn.id < log.next) throw new Error(`turn ${turn.id}: ids go on from ${log.next}`)
      const [node] = branchOf([turn])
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
