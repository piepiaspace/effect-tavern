// What was asked, checked once for both entries (`tavern inspect` and `tavern-inspect`): the command and its words, the
// flags that mean something to it, and the conversation it is about. An answer is one string for stdout: the report's
// lines, or with --json one line `{format, version, command, result}`.
import { Refusal } from "./raw.ts"
import type { About, Conversation, TreeSource } from "./source.ts"

export interface Flags {
  readonly json: boolean
  readonly full: boolean
  readonly head: boolean
  readonly failed: boolean
  readonly limit: number | null
  readonly story: number | null
  readonly chat: number | null
}
export interface Request extends Flags {
  readonly command: string
  readonly words: string[]
}

export const USAGE = `tavern inspect <file> [command]

Reads a story or chat backup (.json), a turn log (turns.jsonl) or a library (tavern.db), and never writes to it.

  summary            what the file holds and what takes its space (the default)
  tree               the branches, long quiet runs folded (--full: every node)
                       --head  the head's line alone
                       --failed  the branches with a failed, cut off or stopped turn
  turn <node>        one node: its input, its stages and tool calls, its failures, the texts it names
  failed             every node that failed, or had a stage fail, the newest first
  search <word...>   the nodes that hold every word, in their text, tools, failures and named texts
  blobs              the texts kept by hash, the largest first, and the nodes that name them
  blob <hash>        one of them as it is, by the start of its hash

  --story <id>, --chat <id>  one conversation of a library or a log
  --limit <n>        how many a list shows (0: all)
  --full             texts whole
  --json             one JSON value: {format, version, command, result}`

const COMMANDS = ["summary", "tree", "turn", "failed", "search", "blobs", "blob"]
const LIMITS: Record<string, number> = { summary: 10, failed: 20, search: 50, blobs: 20 }
export const limitOf = (r: Request): number => r.limit ?? LIMITS[r.command] ?? 0

export const requestOf = (given: readonly string[], flags: Flags): Request => {
  const command = given.length ? given[0] : "summary"
  const words = given.slice(1)
  const wrong = (message: string): Refusal => new Refusal("inspect-usage", message)
  if (!COMMANDS.includes(command)) throw wrong(`no command ${command}: ${COMMANDS.join(", ")}`)
  const takes =
    command === "search" ? "at least one word" : command === "turn" ? "one node id" : "the start of one hash"
  const one = command === "turn" || command === "blob"
  if (one ? words.length !== 1 : command === "search" ? words.length === 0 : false)
    throw wrong(`${command} takes ${takes}`)
  if (!one && command !== "search" && words.length) throw wrong(`${command} takes nothing after it: ${words.join(" ")}`)
  if (command === "search" && words.every((w) => w === "")) throw wrong("search takes at least one word")
  if (command === "turn" && !/^#?\d+$/.test(words[0])) throw wrong(`${words[0]} is not a node id`)
  if (command === "blob" && !/^[0-9a-f]+$/i.test(words[0])) throw wrong(`${words[0]} is not the start of a hash`)
  if ((flags.head || flags.failed) && command !== "tree") throw wrong("--head and --failed go with tree")
  if (flags.head && flags.failed) throw wrong("--head and --failed are two different trees")
  if (flags.story !== null && flags.chat !== null) throw wrong("--story and --chat name two conversations")
  if (flags.limit !== null && LIMITS[command] === undefined) throw wrong(`--limit does not go with ${command}`)
  return {
    json: flags.json,
    full: flags.full,
    head: flags.head,
    failed: flags.failed,
    limit: flags.limit,
    story: flags.story,
    chat: flags.chat,
    command,
    words,
  }
}

const listed = (all: readonly Conversation[]): string => {
  const first = all.slice(0, 12).map((c) => `${c.kind} ${c.id ?? "?"}`)
  return `${first.join(", ")}${all.length > 12 ? `, … ${all.length - 12} more` : ""}`
}

/** The conversations a request is about: the one it names, or all. */
export const chosen = (source: { readonly conversations: Conversation[] }, r: Request): Conversation[] => {
  const id = r.story ?? r.chat
  if (id === null) return source.conversations
  const kind = r.story === null ? "chat" : "story"
  const found = source.conversations.filter((c) => c.kind === kind && c.id === id)
  if (!found.length)
    throw new Refusal("not-in-file", `no ${kind} ${id} here; it holds ${listed(source.conversations) || "none"}`)
  return found
}
/** The one conversation a node id or a tree is of. */
export const chosenOne = (source: { readonly conversations: Conversation[] }, r: Request): Conversation => {
  const found = chosen(source, r)
  if (found.length > 1)
    throw new Refusal(
      "inspect-usage",
      `${r.command} is of one conversation: add --story <id> or --chat <id> (${listed(found)})`,
    )
  if (!found.length) throw new Refusal("not-in-file", "there is no conversation here")
  return found[0]
}

export function answer<T>(r: Request, about: About, result: T, lines: () => string[]): string {
  if (r.json) return `${JSON.stringify({ format: about.format, version: about.version, command: r.command, result })}\n`
  return `${lines().join("\n")}\n`
}

/** What every tree command is given. */
export interface Asked {
  readonly request: Request
  readonly about: About
  readonly source: TreeSource
}
