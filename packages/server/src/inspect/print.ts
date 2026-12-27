// Reports as a person reads them. What came out of the file is untrusted: its control characters are shown, never sent
// to the terminal (as term/screen.ts `terminalText` does for the host, whose module needs Bun).
import type { Trouble } from "./facts.ts"
import { bytesOf, json, textOf, type Cut } from "./raw.ts"
import type { About, Conversation } from "./source.ts"

const plain = (s: string): string =>
  // oxlint-disable-next-line no-control-regex -- terminal control bytes must be visible in untrusted text.
  s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
/** On one line. */
export const flat = (s: string): string => plain(s.replace(/\s+/g, " ").trim())

export const size = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`
export const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`

/** Text under a heading, each of its lines indented; what was left out is said after it. */
export const block = (t: Cut, indent: string): string[] => {
  const lines = plain(t.text.trimEnd())
    .split("\n")
    .map((l) => (l ? indent + l : ""))
  if (t.cut) lines.push(`${indent}… ${t.chars - t.text.length} more characters (--full)`)
  return lines
}

export const named = (c: Conversation): string => {
  const id = c.kind === "unknown" ? "conversation" : `${c.kind} ${c.id ?? "?"}`
  const card = c.card ? ` [${flat(c.card)}]` : ""
  return `${id}${c.title ? ` ${flat(c.title)}` : ""}${card}`
}

/** `✗ narrate upstream HTTP 429: quota` */
export const troubleLine = (t: Trouble, most: number): string => {
  const status = typeof t.detail["status"] === "number" ? ` HTTP ${String(t.detail["status"])}` : ""
  const message = flat(t.message.slice(0, most))
  return `✗ ${flat(t.where)}${t.code ? ` ${flat(t.code)}` : ""}${status}${message ? `: ${message}` : ""}`
}
/** The whole of it: its message, then each fact kept beside it. */
export const troubleBlock = (t: Trouble, indent: string, clip: (s: string) => Cut): string[] => {
  const lines = [`${indent}${troubleLine(t, 0)}`]
  if (t.message) lines.push(...block(clip(t.message), `${indent}  `))
  for (const key of Object.keys(t.detail)) {
    if (key === "status") continue
    const text = textOf(t.detail[key])
    if (text.length < 100 && !text.includes("\n")) lines.push(`${indent}  ${flat(key)} ${plain(text)}`)
    else lines.push(`${indent}  ${flat(key)}`, ...block(clip(text), `${indent}    `))
  }
  return lines
}

export const heading = (about: About): string => {
  const version =
    about.version === null ? "" : about.format === "library" ? ` user_version ${about.version}` : ` v${about.version}`
  return `${about.format}${version} · ${size(about.bytes)}`
}

/** `key value` lines, a long value cut and an empty one left out. */
export const factLines = (facts: Record<string, unknown>): string[] => {
  const lines: string[] = []
  for (const key of Object.keys(facts)) {
    const value = facts[key]
    if (value === null || value === undefined) continue
    const text = flat(textOf(value))
    if (text === "[]" || text === "{}") continue
    lines.push(`${flat(key)} ${text.length > 400 ? `${text.slice(0, 400)}… (${size(bytesOf(json(value)))})` : text}`)
  }
  return lines
}
export const more = (shown: number, total: number, what: string): string[] =>
  total > shown ? [`… ${total - shown} more ${what} (--limit ${total})`] : []
