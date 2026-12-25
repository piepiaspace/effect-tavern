// A free chat's store (#352), the chat session's one port: its log of ChatTurns (chat.ts), written change by change with
// the model calls each change files, the blobs its nodes name by hash (a tool's output past the inline ceiling, a long
// system prompt: `chatTurnBlobHashes`), its Run settings, and the incident grant the host bound it to. A blob rides the
// write of the node that names it, never a write of its own, so a store holds no blob that no node names, and one goes
// with the last node naming it. The server's is its SQLite rows (sqlite-chats.ts, the blobs in its `blob` table with a
// `tool_ref` edge each); this one is held in memory.
import {
  applyChatSettingsPatch,
  chatTurnBlobHashes,
  storedChatSettings,
  type ChatIncidentGrant,
  type ChatSettings,
  type ChatSettingsPatch,
  type ChatTurn,
} from "./chat.ts"
import { ObjectId } from "./ids.ts"
import * as Log from "./log.ts"
import { attachmentHashes } from "./prompt-input.ts"
import type { ChatCall, Filed } from "./session.ts"

/** What a chat's holder files beside a change, in the same write: the model calls under the node they belong to, and
 *  the blobs the change's nodes name that the store may not hold yet, by content hash. A story's filing exactly. */
export type ChatFiled = Filed<ChatCall>

/** A chat's persistence. One holder at a time, as a story's (session.ts `Store`): a node a dead run left `pending` is
 *  the holder's to settle on open. */
export interface ChatStore extends Log.Store<ChatTurn, ChatFiled> {
  /** The bodies of the hashes this chat's nodes name now; a hash it does not name is left out. */
  readonly readBlobs: (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>
  /** The Run settings as stored (normalized: chat.ts `normalizeChatSettings`), and a patch of them a setting at a time,
   *  answering the settings it left (in the same write: no read after it). */
  readonly settings: {
    readonly read: () => ChatSettings
    readonly patch: (patch: ChatSettingsPatch) => ChatSettings
  }
  /** The incident the host bound this chat to, read at each call; none when it is bound to none. No patch reaches it. */
  readonly grant: () => ChatIncidentGrant | undefined
}

/** A chat kept as JSON: its log, the blobs its nodes name by hash, its settings and its grant. */
export interface ChatStoreJson {
  readonly log: Log.Snapshot<ChatTurn>
  readonly bodies: Readonly<Record<string, string>>
  readonly settings?: ChatSettings
  readonly grant?: ChatIncidentGrant
}

const named = (log: Log.Log<ChatTurn>): Set<ObjectId> =>
  new Set([...log.nodes.values()].flatMap((t) => [...chatTurnBlobHashes(t), ...attachmentHashes(t.input)]))

/** A chat store held in memory, empty or from a chat saved as JSON, and saved again with `toJSON`; `calls` is every
 *  call filed, in order (what the server's call table would hold). */
export const createChatStore = (
  saved?: ChatStoreJson,
): ChatStore & { readonly toJSON: () => ChatStoreJson; readonly calls: readonly ChatCall[] } => {
  let log: Log.Log<ChatTurn> | undefined = saved && Log.of(saved.log)
  let bodies = new Map(Object.entries(saved?.bodies ?? {}).map(([hash, body]) => [ObjectId.make(hash), body] as const))
  let settings = storedChatSettings(saved?.settings ?? {})
  const grant = saved?.grant
  const calls: ChatCall[] = []
  return {
    read: () => log && Log.snapshot(log),
    write: (_change, next, filed) => {
      log = next
      if (filed) calls.push(...filed.calls)
      const live = named(next)
      for (const [hash, body] of filed?.bodies ?? []) if (live.has(hash)) bodies.set(hash, body)
      bodies = new Map([...bodies].filter(([hash]) => live.has(hash)))
    },
    readBlobs: (hashes) => {
      const live = log ? named(log) : new Set<ObjectId>()
      return new Map(hashes.flatMap((h) => (live.has(h) && bodies.has(h) ? [[h, bodies.get(h)!] as const] : [])))
    },
    settings: {
      read: () => settings,
      patch: (patch) => (settings = applyChatSettingsPatch(settings, patch)),
    },
    grant: () => grant,
    calls,
    toJSON: () => ({
      log: log ? Log.snapshot(log) : { nodes: [], head: null },
      bodies: Object.fromEntries(bodies),
      ...(Object.keys(settings).length && { settings }),
      ...(grant && { grant }),
    }),
  }
}
