// Browser-safe facts shared by live tool execution and replay of a stored result.
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { Schema } from "effect"
import { hashUtf8, ObjectId } from "../storage.ts"

export const INLINE_TOOL_RESULT_BYTES = 16 * 1024 // 16 KiB UTF-8 内联阈值
export const EXCERPT_HEAD_CHARS = 1_500
export const EXCERPT_TAIL_CHARS = 1_000

/** 工具输出载荷：持久化边界统一收紧为 `Schema.Json` 保证跨 SQLite / SSE / CAS / MCP 可序列化；
 *  超过 16 KiB 自动将完整 UTF-8 正文写入 SQLite `blob` 表并登记 `tool_ref`，节点内只留头尾节选信封。 */
export const ToolOutputPayload = Schema.Union([
  Schema.Struct({
    storage: Schema.Literal("inline"),
    value: Schema.Json,
  }),
  Schema.Struct({
    storage: Schema.Literal("blob"),
    hash: ObjectId,
    byteLength: Schema.Int.check(Schema.isGreaterThan(0)),
    totalLines: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    head: Schema.String,
    tail: Schema.String,
    summary: Schema.optionalKey(Schema.String),
  }),
])
export type ToolOutputPayload = typeof ToolOutputPayload.Type

/** Where an output too large to keep inline goes whole, by its content hash (the store's blob CAS, filed with the node
 *  that names it: its `tool_ref`). */
export interface BlobSink {
  readonly put: (hash: ObjectId, text: string) => void
}

const lone = /\p{Surrogate}/gu
/** Text a content hash can name: an unpaired surrogate (no UTF-8 has one) as U+FFFD. */
export const wellFormed = (s: string): string => s.replace(lone, "\uFFFD")
/** The first `n` characters, aligned to a line boundary in the second half when present and never splitting a surrogate pair. */
const alignedHeadEnd = (text: string, limit: number): number => {
  let end = Math.min(limit, text.length)
  if (end < text.length) {
    const lineEnd = text.lastIndexOf("\n", end)
    if (lineEnd > Math.floor(end / 2)) end = lineEnd
    if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
  }
  return end
}

/** The last `keep` characters, aligned to a line boundary in the first half when present and never splitting a surrogate pair. */
const alignedTailStart = (text: string, keep: number): number => {
  let start = Math.max(0, text.length - keep)
  if (start > 0) {
    const lineStart = text.indexOf("\n", start)
    if (lineStart >= 0 && lineStart < start + Math.floor(keep / 2)) start = lineStart + 1
    if (start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++
  }
  return start
}

/** The first `n` characters, a surrogate pair never split. */
export const head = (s: string, n: number) =>
  /[\uD800-\uDBFF]/.test(s[n - 1] ?? "") ? s.slice(0, n - 1) : s.slice(0, n)

export const excerptOf = (text: string, byteLength: number) => ({
  byteLength,
  totalLines: text.split("\n").length,
  head: text.slice(0, alignedHeadEnd(text, EXCERPT_HEAD_CHARS)),
  tail: text.slice(alignedTailStart(text, EXCERPT_TAIL_CHARS)),
})

/** A tool's output as it is kept: inline up to `INLINE_TOOL_RESULT_BYTES` of UTF-8 (a string as itself, any other value
 *  as indented JSON), else whole in the blob sink and, on the node, its line/code-point-aligned head and tail with its
 *  size and hash. */
export const trimToolOutput = (value: Schema.Json, sink: BlobSink): ToolOutputPayload => {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  const text = wellFormed(raw)
  const byteLength = utf8ToBytes(text).length
  if (byteLength <= INLINE_TOOL_RESULT_BYTES) return { storage: "inline", value }
  const hash = hashUtf8(text)
  sink.put(hash, text)
  return { storage: "blob", hash, ...excerptOf(text, byteLength) }
}

/** Page a kept-apart output back by its hash. */
export const READ_OUTPUT = "read_output"

export const excerptForModel = (hash: string, out: ReturnType<typeof excerptOf> & { readonly summary?: string }) =>
  `[output of ${out.byteLength} bytes in ${out.totalLines} lines, kept whole as blob ${hash}; ${READ_OUTPUT} pages ` +
  `it back by that hash; its first ${out.head.length} and last ${out.tail.length} characters follow${out.summary ? `. ${out.summary}` : ""}]\n${out.head}\n[… the middle left out …]\n${out.tail}`

/** A tool's output as the model reads it: an inline value as itself; a kept-apart one as its head and tail around a line
 *  that says what was left out, where it is kept, and how to read it (`READ_OUTPUT`). */
export const outputForModel = (out: ToolOutputPayload): Schema.Json =>
  out.storage === "inline" ? out.value : excerptForModel(out.hash, out)
