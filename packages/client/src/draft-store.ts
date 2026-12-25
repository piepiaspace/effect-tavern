// The device's memory of what is typed and not sent (#369): each story's box, the line it revises and the line waiting
// for its turn (reading.ts), and each free chat's (chat-lines.ts), so a reload loses none of it. A home tab's or a chat
// draft's words are saved with their tab (tabs.ts). Newest last; past the bounds the oldest goes.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import { lines, queued as queuedLines, revisions, setLine, setQueued } from "./chat-lines.ts"
import { composition, emptyDraft, queued, revising } from "./composition.ts"
import { type ChatDraft, emptyChatDraft, type Queued } from "./prompt-draft.ts"
import { reading, type Unsent } from "./reading.ts"
import type { Revision } from "./revision.ts"
import { soon } from "./soon.ts"

const KEY = "drafts"
const MOST = 40
/** Half of what a browser grants a page's storage, in characters: attachments are the bulk of it. */
const ROOM = 2_000_000

interface ChatUnsent {
  readonly box: ChatDraft
  readonly revising: Revision<ChatDraft> | null
  readonly queued: Queued<ChatDraft> | null
}

/** Each record as last written, its JSON by its key. */
const kept = new Map<string, string>()

const unsentNow = (): ReadonlyMap<string, unknown> => {
  const all = new Map<string, unknown>()
  for (const [id, story] of reading.unsent()) all.set(`story/${id}`, story)
  const [boxes, revised, waiting] = [registry.get(lines), registry.get(revisions), registry.get(queuedLines)]
  for (const id of new Set([boxes, revised, waiting].flatMap((m) => Object.keys(m).map(Number)))) {
    const next = waiting[id]
    const chat: ChatUnsent = {
      box: boxes[id] ?? emptyChatDraft,
      revising: revised[id] ?? null,
      queued: next ? { ...next, parked: true } : null,
    }
    all.set(`chat/${id}`, chat)
  }
  return all
}

const save = (): void => {
  const now = unsentNow()
  for (const key of kept.keys()) if (!now.has(key)) kept.delete(key)
  for (const [key, value] of now) {
    const json = JSON.stringify(value)
    if (kept.get(key) === json) continue
    kept.delete(key) // written again at the newest end
    kept.set(key, json)
  }
  let size = [...kept.values()].reduce((n, json) => n + json.length, 0)
  for (const [key, json] of kept) {
    if (kept.size <= MOST && size <= ROOM) break
    kept.delete(key)
    size -= json.length
  }
  try {
    const rows = [...kept].map(([key, json]) => `[${JSON.stringify(key)},${json}]`)
    if (rows.length) localStorage.setItem(KEY, `[${rows.join(",")}]`)
    else localStorage.removeItem(KEY)
  } catch {
    // no storage, or no room left in it: the words live as long as the page does
  }
}

let unwire: (() => void) | undefined

/** Once, as the page boots, before any tab is entered: what the last page left, then every change after it. */
export const restoreDrafts = (): void => {
  unwire?.()
  kept.clear()
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]") as [string, unknown][]
    for (const [key, value] of rows) {
      const [kind, n] = key.split("/")
      const id: StoryId = JSON.parse(n)
      if (kind === "story") {
        const story = value as Unsent
        reading.recall(id, { ...story, composition: { ...emptyDraft(), ...story.composition } })
      } else {
        const chat = value as ChatUnsent
        setLine(id, { ...emptyChatDraft, ...chat.box })
        if (chat.queued) setQueued(id, chat.queued)
        if (chat.revising) registry.update(revisions, (m) => ({ ...m, [id]: chat.revising! }))
      }
      kept.set(key, JSON.stringify(value))
    }
  } catch {
    // nothing kept, or nothing readable
  }
  const later = soon(save)
  const stops = [composition, revising, queued, lines, revisions, queuedLines].map((atom) =>
    registry.subscribe<unknown>(atom, later),
  )
  unwire = () => {
    for (const stop of stops) stop()
    later.dispose()
  }
}
