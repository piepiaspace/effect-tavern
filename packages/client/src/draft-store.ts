// The device's memory of what is typed and not sent (#369): each story's box, the line it revises and the line waiting
// for its turn (reading.ts), and each free chat's (chat-lines.ts), so a reload loses none of it. A home tab's or a chat
// draft's words are saved with their tab (tabs.ts). Newest last. The attached texts are what takes the room: past the
// bound, or a week after they were last touched, they go and the words stay; only then does the oldest go whole.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import { lines, queued as queuedLines, revisions, setLine, setQueued } from "./chat-lines.ts"
import { composition, emptyDraft, queued, revising } from "./composition.ts"
import { type ChatDraft, emptyChatDraft, keepOnDevice, type Queued, wordsOnly } from "./prompt-draft.ts"
import { reading, type Unsent } from "./reading.ts"
import type { Revision } from "./revision.ts"
import { soon } from "./soon.ts"

const KEY = "drafts"
const MOST = 40
/** Half of what a browser grants a page's storage, in characters. */
const ROOM = 2_000_000
const WEEK = 7 * 86_400_000

interface ChatUnsent {
  readonly box: ChatDraft
  readonly revising: Revision<ChatDraft> | null
  readonly queued: Queued<ChatDraft> | null
}

/** Each record by its key as it was last found changed, and when that was. */
const kept = new Map<string, { readonly json: string; readonly at: number }>()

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
    if (kept.get(key)?.json === json) continue
    kept.delete(key) // written again at the newest end
    kept.set(key, { json, at: Date.now() })
  }
  const rows = [...kept].slice(-MOST).map(([key, { json, at }]) => ({ key, json, at }))
  let size = rows.reduce((n, row) => n + row.json.length, 0)
  for (const cut of [wordsOnly, () => ""])
    for (const row of rows) {
      if (size <= ROOM) break
      const left = cut(row.json)
      size -= row.json.length - left.length
      row.json = left
    }
  const left = rows.filter((row) => row.json).map(({ key, json, at }) => `[${JSON.stringify(key)},${json},${at}]`)
  keepOnDevice(KEY, left.length ? `[${left.join(",")}]` : null)
}

let unwire: (() => void) | undefined

/** Once, as the page boots, before any tab is entered: what the last page left, then every change after it. */
export const restoreDrafts = (now = Date.now()): void => {
  unwire?.()
  kept.clear()
  const left = new Map<string, number>()
  let stale = false
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]") as [string, unknown, number?][]
    for (const [key, whole, at = now] of rows) {
      const old = now - at > WEEK
      const value = old ? JSON.parse(wordsOnly(JSON.stringify(whole))) : whole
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
      left.set(key, at)
      stale ||= old
    }
  } catch {
    // nothing kept, or nothing readable
  }
  // as the page holds them now, so only a change made on it dates one anew
  const held = unsentNow()
  for (const [key, at] of left) if (held.has(key)) kept.set(key, { json: JSON.stringify(held.get(key)), at })
  if (stale) save()
  const later = soon(save)
  const stops = [composition, revising, queued, lines, revisions, queuedLines].map((atom) =>
    registry.subscribe<unknown>(atom, later),
  )
  unwire = () => {
    for (const stop of stops) stop()
    later.dispose()
  }
}
