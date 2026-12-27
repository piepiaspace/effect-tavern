import { Effect, Option, Schema } from "effect"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import { toolResultOutput, type ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { EXCERPT_HEAD_CHARS, EXCERPT_TAIL_CHARS, INLINE_TOOL_RESULT_BYTES, type ToolOutputPayload } from "../chat.ts"
import { alignedHeadEnd, alignedTailStart, outputForModel, READ_OUTPUT, wellFormed } from "../chat-fold.ts"
import { utf8End } from "../context-engine/evidence.ts"
import { ObjectId } from "../ids.ts"
import type { AgentTool, BlobCasPort } from "./types.ts"

/** A page of a kept-apart output, strictly bounded in UTF-8 bytes so even CJK/emoji pages stay well under 16 KiB. */
export const PAGE_BYTES = 8 * 1024

/** `text` from character `offset`, as much as fits in `maxBytes` of UTF-8, a surrogate pair never split; `nextOffset`
 *  where the next page starts, absent on the last. */
export const pageOf = (text: string, offset: number, maxBytes = PAGE_BYTES) => {
  const from = Math.max(0, Math.min(Math.floor(offset), text.length))
  const end = utf8End(text, from, maxBytes)
  return {
    text: text.slice(from, end),
    offset: from,
    ...(end < text.length && { nextOffset: end }),
    length: text.length,
  }
}

/** Single full-stack ToolResultPolicy: inline up to `maxInlineBytes` UTF-8 bytes; above that, spill whole text to CAS
 *  and return a line/code-point aligned `keepEnds` excerpt + `ToolOutputPayload` on `detail.output`. */
export const applyToolResultPolicy = (
  result: ToolResult,
  callName: string,
  cas?: BlobCasPort,
  maxInlineBytes = INLINE_TOOL_RESULT_BYTES,
): Effect.Effect<ToolResult, unknown> => {
  if (!result.ok || callName === READ_OUTPUT) return Effect.succeed(result)
  const raw = typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2)
  if (raw === undefined) return Effect.succeed(result)
  const text = wellFormed(raw)
  const byteLength = utf8ToBytes(text).length
  const withinLimit = cas
    ? byteLength <= maxInlineBytes
    : byteLength <= maxInlineBytes && utf8ToBytes(toolResultOutput(result).value).length <= maxInlineBytes
  if (withinLimit) return Effect.succeed(result)
  if (!cas) {
    return Effect.succeed({
      ok: false,
      code: "result_too_large",
      message: `Tool result exceeds ${maxInlineBytes} bytes, and this invocation has no blob store.`,
    })
  }
  return cas.put(text).pipe(
    Effect.map((hash) => {
      const head = text.slice(0, alignedHeadEnd(text, EXCERPT_HEAD_CHARS))
      const tail = text.slice(alignedTailStart(text, EXCERPT_TAIL_CHARS))
      const totalLines = text.split("\n").length
      const objectHash = Schema.decodeUnknownOption(ObjectId)(hash)
      const output: ToolOutputPayload | undefined = Option.isSome(objectHash)
        ? { storage: "blob", hash: objectHash.value, byteLength, totalLines, head, tail }
        : undefined
      const modelValue = output
        ? outputForModel(output)
        : `[output of ${byteLength} bytes in ${totalLines} lines, kept whole as blob ${hash}; ${READ_OUTPUT} pages ` +
          `it back by that hash; its first ${head.length} and last ${tail.length} characters follow]\n${head}\n[… the middle left out …]\n${tail}`
      const existing =
        result.detail && typeof result.detail === "object" && !Array.isArray(result.detail)
          ? (result.detail as Record<string, unknown>)
          : {}
      return {
        ok: true as const,
        value: modelValue,
        detail: { ...existing, storage: "cas", hash, bytes: byteLength, ...(output && { output }) },
      }
    }),
  )
}

const ReadOutputInput = Schema.Struct({
  hash: Schema.String.check(Schema.isNonEmpty()),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})

export const makeReadOutputTool = (cas: BlobCasPort): AgentTool => {
  const base = loopTool(
    ReadOutputInput,
    "Read a large tool output or an omitted conversation attachment a page at a time, by the blob hash named in its " +
      "excerpt or omitted attachment tag. Start at offset 0 (or leave it out) and continue from nextOffset until it is absent.",
    ({ hash, offset }) =>
      cas
        .read(hash)
        .pipe(
          Effect.map((text): ToolResult =>
            text === undefined
              ? { ok: false, code: "not_found", message: `No output or attachment is kept under ${hash}.` }
              : { ok: true, value: pageOf(text, offset ?? 0) },
          ),
        ),
  )
  return {
    description: base.description,
    inputSchema: base.inputSchema,
    probe: true,
    execute: (input, context) => base.execute(input, context),
  }
}
