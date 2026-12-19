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
  now: () => { readonly derived: Derived; readonly scene: Pick<Scene, "amend"> },
  chain: (id: NodeId) => readonly Turn[],
  port: StoryContextPort,
) => {
  /** The player's own change to the notes at `id`. It touches no state, so nothing under the node is refolded. */
  const write = (id: NodeId, plan: (path: readonly Turn[], notes: Notes) => NotePlan): Change => {
    const S = now()
    const path = chain(id)
    const { ops, bodies } = plan(path, S.derived.at(path).notes())
    return S.scene.amend(id, (cur) => ({
      node: { ...cur, noteOps: mergeNoteOps(cur.noteOps, ops) },
      fold: false,
      bodies,
    }))!
  }
  return {
    /** One note in force at `id` (or recalled on `id` if later forgotten/overwritten), in full. */
    note: (id: NodeId, key: string): NoteText => {
      const path = chain(id)
      const cleaned = cleanKey(key)
      const live = now().derived.at(path).notes().get(cleaned)
      if (live) {
        const texts = port.readNoteBodies([live.bodyHash, ...(live.supersedes ? [live.supersedes] : [])])
        const before = live.supersedes && texts.get(live.supersedes)
        return { key: live.key, body: texts.get(live.bodyHash) ?? "", ...(before !== undefined && { before }) }
      }
      const recalled = path.at(-1)?.recalledNotes?.find((n) => cleanKey(n.key) === cleaned)
      if (recalled) {
        const texts = port.readNoteBodies([recalled.bodyHash])
        return { key: recalled.key, body: texts.get(recalled.bodyHash) ?? "" }
      }
      throw new Rejected({ message: `node ${id}: no note "${key}"` })
    },
    /** A note the player writes: it cites the turns it already did, or the one it is written at. */
    setNote: (id: NodeId, draft: { key: string; summary: string; body: string }): Change =>
      write(id, (path, notes) =>
        planUpsert(path, notes, { ...draft, turnRefs: notes.get(cleanKey(draft.key))?.turnRefs ?? [id] }),
      ),
    forgetNote: (id: NodeId, key: string): Change => write(id, (_path, notes) => planForget(notes, key)),
  }
}
