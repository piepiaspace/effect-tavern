// What an inspected file is, told by its content (the name is only a hint for a file that is not what it says), and the
// one shape three of the four kinds are read through: conversations, each a tree of nodes, and the texts their nodes
// name by hash. A turn log (log.ts) has records and no tree. Nothing here writes, or leaves a file beside the one read.
import { Buffer } from "node:buffer"
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { backupOf, unknownJson } from "./backup.ts"
import { openLibrary } from "./library.ts"
import { readLog, type TurnLog } from "./log.ts"
import { messageOf, Refusal, type Obj } from "./raw.ts"

export interface Conversation {
  readonly kind: string // "story" | "chat" | "unknown"
  readonly id: number | null
  readonly title: string | null
  readonly card: string | null
  readonly head: number | null
}
export interface RawNode {
  readonly id: number
  readonly parent: number | null
  readonly bytes: number
  readonly json: Obj
}
export interface BlobRef {
  readonly conversation: number | null
  readonly node: number
}
export interface Blob {
  readonly hash: string
  readonly bytes: number
  /** What names it: "note", "tool", "attachment"; in a library also "call" and what keeps assets' versions. */
  readonly kinds: string[]
  /** The nodes that name it, the first `REFS` of them; `refCount` counts all. */
  readonly refs: BlobRef[]
  readonly refCount: number
}
export interface FiledCallRow {
  readonly seq: number
  /** None: the row could not be read, and `problem` says why. */
  readonly call: Obj | null
  readonly problem: string
}
/** A stored picture or sound a library holds for a node. `text`: by an address in its text alone, kept since before a
 *  node's records named them (sqlite-media.ts `legacy_node_media`). */
export interface HeldMedia {
  readonly hash: string
  readonly mime: string
  readonly bytes: number
  readonly text: boolean
}
/** Conversations read one node at a time, so a library is never held whole. */
export interface TreeSource {
  readonly conversations: Conversation[]
  /** Answers how many nodes could not be read. */
  readonly each: (c: Conversation, visit: (node: RawNode) => void) => number
  readonly node: (c: Conversation, id: number) => RawNode | undefined
  readonly body: (hash: string) => string | undefined
  /** The largest texts, those of `only` alone when given; `most` 0: all of them. */
  readonly blobs: (only: Conversation | undefined, most: number) => { total: number; bytes: number; top: Blob[] }
  readonly hashes: (prefix: string) => string[]
  /** The model calls filed under a node (a library alone keeps them); `failed`: those that failed, of the whole tree. */
  readonly calls: (c: Conversation, node: number) => FiledCallRow[]
  readonly failedCalls: (c: Conversation) => { node: number; row: FiledCallRow }[]
  /** What a library holds for a node; none from a file that carries no media (a backup). */
  readonly media: (c: Conversation, node: number) => HeldMedia[] | undefined
  readonly close: () => void
}
/** What a file says of itself, and what this reading of it found missing. */
export interface About {
  readonly format: string // "story" | "chat" | "turns" | "library" | "json"
  readonly version: number | null
  readonly bytes: number
  readonly facts: Obj
  readonly notes: string[]
}
export interface Opened {
  readonly about: About
  readonly tree?: TreeSource
  readonly log?: TurnLog
}

const MAGIC = "SQLite format 3\u0000"

const opening = (path: string): string => {
  const fd = openSync(path, "r")
  try {
    const head = Buffer.alloc(16)
    const n = readSync(fd, head, 0, 16, 0)
    return head.toString("latin1", 0, n)
  } finally {
    closeSync(fd)
  }
}

const sizeOf = (path: string): number => {
  let isFile = false
  let size = 0
  try {
    const s = statSync(path)
    isFile = s.isFile()
    size = s.size
  } catch (e) {
    throw new Refusal("no-file", messageOf(e))
  }
  if (!isFile) throw new Refusal("no-file", `${path} is not a file`)
  if (size === 0) throw new Refusal("file-unreadable", `${path} is empty`)
  return size
}

export const openSource = (path: string): Opened => {
  const bytes = sizeOf(path)
  let text = ""
  try {
    if (opening(path) === MAGIC) return openLibrary(path, bytes)
    if (/\.(db|sqlite3?)$/i.test(path)) throw new Refusal("file-unreadable", `${path} is not a SQLite database`)
    text = readFileSync(path, "utf8")
  } catch (e) {
    if (e instanceof Refusal) throw e
    throw new Refusal("file-unreadable", messageOf(e))
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let whole: unknown
  try {
    whole = JSON.parse(text)
  } catch (e) {
    const log = readLog(text, bytes)
    if (log) return log
    throw new Refusal("file-unreadable", `not a SQLite library, a JSON export or a turn log: ${messageOf(e)}`)
  }
  return backupOf(whole, bytes) ?? readLog(text, bytes) ?? unknownJson(whole, bytes)
}
