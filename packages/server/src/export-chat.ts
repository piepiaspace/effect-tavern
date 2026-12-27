// A free chat leaves the library the two ways a story does (export.ts): as a backup, its ChatTurn tree whole as JSON
// (every node with its run snapshot and its steps, every branch, head and next, the bodies its nodes name by hash, its
// Run settings and the incident it was opened on), what an import would read back; and as a reading copy, the head's
// line as Markdown: each line asked, quoted, what the model wrote, and each tool call as one line (its name, its input,
// how it ended), the output left to the backup; no reasoning; a turn that did not end well says how. Pure over what the
// library holds.
import { type ChatIncidentGrant, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import type { StoredChat } from "@effect-tavern/runtime/src/library.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"

export interface ExportedChat {
  readonly chat: StoredChat
  readonly snapshot: L.Snapshot<ChatTurn>
  /** The bodies its nodes name (a tool's output kept apart, a long system prompt, an attachment), by hash. */
  readonly blobs: ReadonlyMap<ObjectId, string>
  readonly grant?: ChatIncidentGrant
}

/** The backup: a format name and version first, so a reader knows what it holds before the tree. */
export const chatBackup = (x: ExportedChat, at = new Date()) => ({
  format: "effect-tavern/chat",
  version: 2, // 2: a line's attachments by hash, their texts in `blobs`
  exported: at.toISOString(),
  chat: {
    id: x.chat.id,
    title: x.chat.title,
    starred: x.chat.starred,
    settings: x.chat.settings,
    updated: x.chat.updated,
  },
  ...(x.grant && { grant: x.grant }),
  snapshot: x.snapshot,
  blobs: Object.fromEntries(x.blobs),
})
export type ChatBackup = ReturnType<typeof chatBackup>

const quoted = (text: string, mark = ""): string[] =>
  text
    .trim()
    .split("\n")
    .map((l, k) => `> ${k === 0 ? mark : ""}${l}`)

/** What a turn asked: the line, and under it the note that went with it, marked. */
const asked = (t: ChatTurn): string[] => {
  const out = t.input.text.trim() ? quoted(t.input.text) : []
  if (t.input.note?.trim()) out.push(...(out.length ? [">"] : []), ...quoted(t.input.note, "（附言）"))
  return out
}

const inline = (v: unknown): string => {
  const s = JSON.stringify(v) ?? ""
  return `\`${(s.length > 200 ? `${s.slice(0, 200)}…` : s).replaceAll("`", "'")}\``
}

/** A turn as it reads: the quote, then its steps in their order (text whole, a tool call a line), then how it ended
 *  when it did not end well. */
const told = (t: ChatTurn): string[] => {
  const out = [asked(t).join("\n")].filter(Boolean)
  let text = ""
  const flush = () => {
    if (text.trim()) out.push(text.trim())
    text = ""
  }
  for (const part of t.steps.flatMap((s) => s.parts)) {
    if (part.type === "text") text += part.text
    if (part.type !== "tool-call") continue
    flush()
    const { name, input, status, error } = part.call
    out.push(`- \`${name}\` ${inline(input)} → ${status}${error ? `: ${error.message}` : ""}`)
  }
  flush()
  if (t.status === "stopped") out.push("*（已停止）*")
  if (t.status === "truncated") out.push("*（回复被截断）*")
  if (t.status === "failed") out.push(`*（失败${t.fault ? `：${t.fault.message}` : ""}）*`)
  return out
}

/** The reading copy: the head line, a turn's blocks separated by a blank line; the head names the chat, its turns and
 *  the time of export. A turn still running is left out. */
export const chatMarkdown = (x: ExportedChat, at = new Date()): string => {
  const line = L.path(L.of(x.snapshot)).filter((t) => t.status !== "pending")
  const head = `# ${x.chat.title ?? "自由对话"}\n\n自由对话 · ${x.chat.turns} 轮 · 导出于 ${at.toISOString().slice(0, 10)}\n\n---`
  return `${[head, ...line.flatMap(told)].join("\n\n")}\n`
}
