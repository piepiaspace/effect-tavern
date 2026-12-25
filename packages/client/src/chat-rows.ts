// Every free conversation as the listing last said: what the chat space and its manager list.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import * as wire from "./chat-wire.ts"
import type { ChatRow } from "./chat-wire.ts"

export const chatRows = Atom.make<readonly ChatRow[]>([]).pipe(Atom.keepAlive)
export const fetchChats = async (): Promise<void> => registry.set(chatRows, await wire.listChats())
export const rowWith = (id: StoryId, f: (r: ChatRow) => ChatRow): void =>
  registry.update(chatRows, (rows) => rows.map((r) => (r.id === id ? f(r) : r)))
export const busy = (id: StoryId, on: boolean): void => rowWith(id, (r) => (r.busy === on ? r : { ...r, busy: on }))

export const remove = async (ids: readonly StoryId[]): Promise<readonly StoryId[]> => {
  const rows = await wire.deleteChats(ids)
  registry.set(chatRows, rows)
  const kept = new Set(rows.map((row) => row.id))
  return ids.filter((id) => !kept.has(id))
}
