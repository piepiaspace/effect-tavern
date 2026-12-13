// A session's notes (context-engine/notes.ts): where their bodies are kept, and what the player reads and writes.
import { createMemoryContextPort, type StoryContextPort } from "./context-engine/index.ts"
import { cleanKey, mergeNoteOps, planForget, planUpsert, type NotePlan, type Notes } from "./context-engine/notes.ts"
import type { NodeId } from "./ids.ts"
import type { Log } from "./log.ts"
import type { Derived } from "./derived.ts"
import type { Scene } from "./pipeline/scene.ts"
import type { NoteText } from "./projection.ts"
import { Rejected } from "./rejected.ts"
import type { Change, Store, Turn } from "./session.ts"
import type { ObjectId } from "./storage.ts"

/** The store a session writes through and the port it reads notes and evidence from. A host that keeps both hands them
 *  over; otherwise the bodies each write files are kept here, beside the log in memory. */
export const contextFor = (store: Store | undefined, given: StoryContextPort | undefined) => {
  if (given) return { store, port: () => given }
  const bodies = new Map<ObjectId, string>()
  const kept: Store = {
    read: () => store?.read(),
    write: (c, log, meta) => {
      store?.write(c, log, meta)
      for (const [hash, body] of meta?.bodies ?? []) bodies.set(hash, body)
    },
  }
  return { store: kept, port: (log: () => Log<Turn>) => createMemoryContextPort(log, bodies) }
}

export const notesFor = (
  now: () => { readonly derived: Derived; readonly amend: Scene["amend"] },
  chain: (id: NodeId) => readonly Turn[],
  port: StoryContextPort,
) => {
  /** The player's own change to the notes at `id`. It touches no state, so nothing under the node is refolded. */
  const write = (id: NodeId, plan: (path: readonly Turn[], notes: Notes) => NotePlan): Change => {
    const S = now()
    const path = chain(id)
    const { ops, bodies } = plan(path, S.derived.at(path).notes())
    return S.amend(id, (cur) => ({ node: { ...cur, noteOps: mergeNoteOps(cur.noteOps, ops) }, fold: false, bodies }))!
  }
  return {
    /** One note in force at `id`, in full. */
    note: (id: NodeId, key: string): NoteText => {
      const note = now().derived.at(chain(id)).notes().get(cleanKey(key))
      if (!note) throw new Rejected({ message: `node ${id}: no note "${key}"` })
      const texts = port.readNoteBodies([note.bodyHash, ...(note.supersedes ? [note.supersedes] : [])])
      const before = note.supersedes && texts.get(note.supersedes)
      return { key: note.key, body: texts.get(note.bodyHash) ?? "", ...(before !== undefined && { before }) }
    },
    /** A note the player writes: it cites the turns it already did, or the one it is written at. */
    setNote: (id: NodeId, draft: { key: string; summary: string; body: string }): Change =>
      write(id, (path, notes) =>
        planUpsert(path, notes, { ...draft, turnRefs: notes.get(cleanKey(draft.key))?.turnRefs ?? [id] }),
      ),
    forgetNote: (id: NodeId, key: string): Change => write(id, (_path, notes) => planForget(notes, key)),
  }
}
