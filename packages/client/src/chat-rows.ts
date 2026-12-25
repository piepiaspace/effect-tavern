// Every free conversation as the listing last said: what the chat space and its manager list, and which of them have a
// title on its way.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import * as wire from "./chat-wire.ts"
import type { ChatRow } from "./chat-wire.ts"

export const chatRows = Atom.make<readonly ChatRow[]>([]).pipe(Atom.keepAlive)
/** The conversations a model is naming now. */
const none: ReadonlySet<StoryId> = new Set<StoryId>()
export const naming = Atom.make(none).pipe(Atom.keepAlive)
export const fetchChats = async (): Promise<void> => {
  const rows = await wire.listChats()
  const ran = new Set(registry.get(chatRows).flatMap((r) => (r.busy ? [r.id] : [])))
  registry.set(chatRows, rows)
  // a run that ended off the stage: its title is on the way too
  for (const r of rows) if (!r.busy && ran.has(r.id)) void firstTitle(r.id)
}
export const rowWith = (id: StoryId, f: (r: ChatRow) => ChatRow): void =>
  registry.update(chatRows, (rows) => rows.map((r) => (r.id === id ? f(r) : r)))
export const busy = (id: StoryId, on: boolean): void => rowWith(id, (r) => (r.busy === on ? r : { ...r, busy: on }))

const named = async (id: StoryId, auto: boolean): Promise<string | null> => {
  registry.update(naming, (on) => new Set([...on, id]))
  try {
    const { title } = await wire.titleChat(id, auto ? { auto } : {})
    if (title !== null) rowWith(id, (r) => ({ ...r, title }))
    return title
  } finally {
    registry.update(naming, (on) => new Set([...on].filter((x) => x !== id)))
  }
}
/** The title the server gives an untitled conversation once a run of it lands; with none it goes on being called by its
 *  first line. */
export const firstTitle = async (id: StoryId): Promise<void> => {
  const titled = (registry.get(chatRows).find((r) => r.id === id)?.title ?? null) !== null
  if (!titled && !registry.get(naming).has(id)) await named(id, true).catch(() => null)
}
/** A title made again at the player's asking; null when the model gave none. */
export const retitle = (id: StoryId): Promise<string | null> => named(id, false)

export const remove = async (ids: readonly StoryId[]): Promise<readonly StoryId[]> => {
  const rows = await wire.deleteChats(ids)
  registry.set(chatRows, rows)
  const kept = new Set(rows.map((row) => row.id))
  return ids.filter((id) => !kept.has(id))
}
