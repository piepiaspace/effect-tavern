// A free chat's store (#352), the chat session's seam: its log of ChatTurns (chat.ts), written change by change with the
// model calls each change files, and the blobs its nodes name by hash (a tool's output past the inline ceiling, a long
// system prompt: `chatTurnBlobHashes`). A blob rides the write of the node that names it, never a write of its own, so
// a store holds no blob that no node names, and one goes with the last node naming it. The server's is its SQLite rows
// (sqlite-chats.ts, the blobs in its `blob` table with a `tool_ref` edge each); this one is held in memory.
import { chatTurnBlobHashes, type ChatTurn } from "./chat.ts"
import { ObjectId, type NodeId } from "./ids.ts"
import * as Log from "./log.ts"
import type { Call } from "./session.ts"

/** What a chat's holder files beside a change, in the same write: the model calls under the node they belong to, and
 *  the blobs the change's nodes name that the store may not hold yet, by content hash. */
export interface ChatFiled {
  readonly node: NodeId
  readonly calls: readonly Call[]
  readonly bodies?: ReadonlyMap<ObjectId, string>
}

/** A chat's persistence and the blobs its nodes name. One holder at a time, as a story's (session.ts `Store`): a node
 *  a dead run left `pending` is the holder's to settle on open. */
export interface ChatStore extends Log.Store<ChatTurn, ChatFiled> {
  /** The bodies of the hashes this chat's nodes name now; a hash it does not name is left out. */
  readonly readBlobs: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>
}

/** A chat kept as JSON: its log and the blobs its nodes name, by hash. */
export interface ChatStoreJson {
  readonly log: Log.Snapshot<ChatTurn>
  readonly bodies: Readonly<Record<string, string>>
}

const named = (log: Log.Log<ChatTurn>): Set<ObjectId> => new Set([...log.nodes.values()].flatMap(chatTurnBlobHashes))

/** A chat store held in memory, empty or from a chat saved as JSON, and saved again with `toJSON`. */
export const createChatStore = (saved?: ChatStoreJson): ChatStore & { readonly toJSON: () => ChatStoreJson } => {
  let log: Log.Log<ChatTurn> | undefined = saved && Log.of(saved.log)
  let bodies = new Map(Object.entries(saved?.bodies ?? {}).map(([hash, body]) => [ObjectId.make(hash), body] as const))
  return {
    read: () => log && Log.snapshot(log),
    write: (_change, next, filed) => {
      log = next
      const live = named(next)
      for (const [hash, body] of filed?.bodies ?? []) if (live.has(hash)) bodies.set(hash, body)
      bodies = new Map([...bodies].filter(([hash]) => live.has(hash)))
    },
    readBlobs: (hashes) => {
      const live = log ? named(log) : new Set<ObjectId>()
      return new Map(hashes.flatMap((h) => (live.has(h) && bodies.has(h) ? [[h, bodies.get(h)!] as const] : [])))
    },
    toJSON: () => ({ log: log ? Log.snapshot(log) : { nodes: [], head: null }, bodies: Object.fromEntries(bodies) }),
  }
}
