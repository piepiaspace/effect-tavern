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
/** Strip staged draft attachments after 7 days of inactivity while preserving typed text. */
const DRAFT_ATTACHMENT_TTL_MS = 7 * 86_400_000

interface ChatUnsent {
  readonly box: ChatDraft
  readonly revising: Revision<ChatDraft> | null
  readonly queued: Queued<ChatDraft> | null
}

interface StoredRecord {
  readonly savedAt: number
  readonly value: unknown
}

const isRecord = (v: unknown): v is StoredRecord =>
  !!v && typeof v === "object" && "savedAt" in v && "value" in v && typeof (v as StoredRecord).savedAt === "number"

const stripStoryAttachments = (story: Unsent): Unsent => ({
  ...story,
  composition: { ...emptyDraft(), ...story.composition, attachments: [] },
  revising: story.revising
    ? { ...story.revising, previous: { ...emptyDraft(), ...story.revising.previous, attachments: [] } }
    : null,
  queued: story.queued ? { ...story.queued, line: { ...emptyDraft(), ...story.queued.line, attachments: [] } } : null,
})

const stripChatAttachments = (chat: ChatUnsent): ChatUnsent => ({
  box: { ...emptyChatDraft, ...chat.box, attachments: [] },
  revising: chat.revising
    ? { ...chat.revising, previous: { ...emptyChatDraft, ...chat.revising.previous, attachments: [] } }
    : null,
  queued: chat.queued ? { ...chat.queued, line: { ...emptyChatDraft, ...chat.queued.line, attachments: [] } } : null,
})

/** Each record as last written: raw value JSON (for change detection) and persisted envelope JSON. */
const kept = new Map<string, { valueJson: string; envelopeJson: string }>()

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
  const ts = Date.now()
  for (const key of kept.keys()) if (!now.has(key)) kept.delete(key)
  for (const [key, value] of now) {
    const valueJson = JSON.stringify(value)
    if (kept.get(key)?.valueJson === valueJson) continue
    kept.delete(key) // written again at the newest end
    kept.set(key, { valueJson, envelopeJson: JSON.stringify({ savedAt: ts, value }) })
  }
  let size = [...kept.values()].reduce((n, row) => n + row.envelopeJson.length, 0)
  for (const [key, row] of kept) {
    if (kept.size <= MOST && size <= ROOM) break
    kept.delete(key)
    size -= row.envelopeJson.length
  }
  try {
    const rows = [...kept].map(([key, row]) => `[${JSON.stringify(key)},${row.envelopeJson}]`)
    if (rows.length) localStorage.setItem(KEY, `[${rows.join(",")}]`)
    else localStorage.removeItem(KEY)
  } catch {
    // no storage, or no room left in it: the words live as long as the page does
  }
}

let unwire: (() => void) | undefined

/** Once, as the page boots, before any tab is entered: what the last page left, then every change after it. */
export const restoreDrafts = (now = Date.now()): void => {
  unwire?.()
  kept.clear()
  let expiredAny = false
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]") as [string, unknown][]
    for (const [key, raw] of rows) {
      const [kind, n] = key.split("/")
      const id: StoryId = JSON.parse(n)
      const savedAt = isRecord(raw) ? raw.savedAt : now
      const expired = now - savedAt > DRAFT_ATTACHMENT_TTL_MS
      const rawValue = isRecord(raw) ? raw.value : raw
      let value: unknown = rawValue
      if (kind === "story") {
        const story = rawValue as Unsent
        const next = expired
          ? stripStoryAttachments(story)
          : { ...story, composition: { ...emptyDraft(), ...story.composition } }
        if (expired) expiredAny = true
        reading.recall(id, next)
        value = next
      } else {
        const chat = rawValue as ChatUnsent
        const next = expired ? stripChatAttachments(chat) : { ...chat, box: { ...emptyChatDraft, ...chat.box } }
        if (expired) expiredAny = true
        setLine(id, next.box)
        if (next.queued) setQueued(id, next.queued)
        if (next.revising) registry.update(revisions, (m) => ({ ...m, [id]: next.revising! }))
        value = next
      }
      const valueJson = JSON.stringify(value)
      kept.set(key, { valueJson, envelopeJson: JSON.stringify({ savedAt, value }) })
    }
  } catch {
    // nothing kept, or nothing readable
  }
  if (expiredAny) save()
  const later = soon(save)
  const stops = [composition, revising, queued, lines, revisions, queuedLines].map((atom) =>
    registry.subscribe<unknown>(atom, later),
  )
  unwire = () => {
    for (const stop of stops) stop()
    later.dispose()
  }
}
