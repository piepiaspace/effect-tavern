// A story's store as a host outside the server keeps it (the SDK's story session): the log's nodes, written change by
// change, and the bodies its nodes name (its notes' and its attachments'), filed in the same write. The server's is its
// SQLite rows (sqlite.ts).
import type { StoryContextPort } from "./context-engine/evidence.ts"
import { createMemoryEvidencePort } from "./context-engine/memory-port.ts"
import type { Turn } from "./journal.ts"
import * as Log from "./log.ts"
import type { Store } from "./session.ts"
import { ObjectId } from "./ids.ts"

/** A story's persistence and the bodies its nodes name. One holder at a time (session.ts `Store`): opening a story turns
 *  a node a dead run left `pending` into `failed` before any action, which is sound only because no other live
 *  holder can be running that node's turn. A store two live sessions share would need a lease per pending node. */
export interface StoryStore extends Store {
  /** The bodies every write filed (`Filed.bodies`), by hash; a hash it never kept is left out. */
  readonly readNoteBodies: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>
}

/** A story kept as JSON: its log and the bodies its nodes name, by hash. */
export interface StoryStoreJson {
  readonly log: Log.Snapshot<Turn>
  readonly bodies: Readonly<Record<string, string>>
}

/** A story store held in memory, empty or from a story saved as JSON, and saved again with `toJSON`. */
export const createStoryStore = (saved?: StoryStoreJson): StoryStore & { readonly toJSON: () => StoryStoreJson } => {
  let snapshot: Log.Snapshot<Turn> | undefined = saved?.log
  const bodies = new Map<ObjectId, string>(
    Object.entries(saved?.bodies ?? {}).map(([hash, body]) => [ObjectId.make(hash), body] as const),
  )
  return {
    read: () => snapshot,
    write: (_change, log, filed) => {
      snapshot = Log.snapshot(log)
      for (const [hash, body] of filed?.bodies ?? []) bodies.set(hash, body)
    },
    readNoteBodies: (hashes) => new Map(hashes.flatMap((h) => (bodies.has(h) ? [[h, bodies.get(h)!] as const] : []))),
    toJSON: () => ({ log: snapshot ?? { nodes: [], head: null }, bodies: Object.fromEntries(bodies) }),
  }
}

/** What a session reads of its history over a story store: search and windows over the log it holds, the bodies from
 *  the store. */
export const storyEvidence = (store: StoryStore, log: () => Log.Log<Turn>): StoryContextPort => ({
  ...createMemoryEvidencePort(log),
  readNoteBodies: store.readNoteBodies,
})
