import { Effect } from "effect"
import { jsonTool } from "@effect-tavern/provider/src/tools.ts"
import type { BlobCasPort } from "./types.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"

const MAX_INLINE_BYTES = 16 * 1024
const HEAD_CHARS = 1_500
const TAIL_CHARS = 1_000

/** Keep large output addressable through the frozen read_output tool without widening the next prompt. */
export const applyToolResultPolicy = (
  result: ToolResult,
  callName: string,
  cas?: BlobCasPort,
): Effect.Effect<ToolResult, unknown> => {
  if (!result.ok || callName === "read_output") return Effect.succeed(result)
  const encoded = JSON.stringify(result.value)
  if (encoded === undefined) return Effect.succeed(result)
  if (new TextEncoder().encode(encoded).byteLength <= MAX_INLINE_BYTES) return Effect.succeed(result)
  if (!cas) {
    return Effect.succeed({
      ok: false,
      code: "result_too_large",
      message: "The tool result exceeded 16 KiB, but this invocation has no blob store.",
    })
  }
  return cas.put(encoded).pipe(
    Effect.map((hash) => {
      const headEnd = alignedHeadEnd(encoded, HEAD_CHARS)
      const tailStart = alignedTailStart(encoded, TAIL_CHARS)
      const value = `${encoded.slice(0, headEnd)}\n… [stored as ${hash}; read_output offset ${headEnd}] …\n${encoded.slice(tailStart)}`
      return {
        ok: true as const,
        value,
        detail: { storage: "cas", hash, bytes: new TextEncoder().encode(encoded).byteLength },
      }
    }),
  )
}

const alignedHeadEnd = (text: string, limit: number): number => {
  let end = Math.min(limit, text.length)
  if (end < text.length) {
    const lineEnd = text.lastIndexOf("\n", end)
    if (lineEnd > Math.floor(end / 2)) end = lineEnd
    if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
  }
  return end
}

const alignedTailStart = (text: string, keep: number): number => {
  let start = Math.max(0, text.length - keep)
  if (start > 0) {
    const lineStart = text.indexOf("\n", start)
    if (lineStart >= 0 && lineStart < start + Math.floor(keep / 2)) start = lineStart + 1
    if (start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++
  }
  return start
}

export const makeReadOutputTool = (cas: BlobCasPort) => {
  const description = "Read a paged section of a large tool result by hash."
  const inputSchema = jsonTool({
    description,
    inputSchema: {
      type: "object",
      properties: { hash: { type: "string" }, offset: { type: "integer", minimum: 0 } },
      required: ["hash"],
      additionalProperties: false,
    },
    execute: () => Effect.succeed({ ok: true as const, value: null }),
  }).inputSchema
  return {
    description,
    inputSchema,
    execute: (input: unknown) => {
      const { hash, offset = 0 } = input as { hash: string; offset?: number }
      return cas
        .read(hash)
        .pipe(
          Effect.map((text): ToolResult =>
            text === undefined
              ? { ok: false, code: "not_found", message: `No output stored under ${hash}.` }
              : { ok: true, value: page(text, offset) },
          ),
        )
    },
  }
}

const page = (text: string, offset: number) => {
  let end = Math.min(text.length, Math.max(0, offset) + 8 * 1024)
  if (end < text.length && end > 0) {
    const c = text.charCodeAt(end - 1)
    if (c >= 0xd800 && c <= 0xdbff) end--
  }
  const from = Math.max(0, Math.min(Math.floor(offset), text.length))
  return {
    text: text.slice(from, end),
    offset: from,
    ...(end < text.length && { nextOffset: end }),
    length: text.length,
  }
}
