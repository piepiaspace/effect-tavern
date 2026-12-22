// Schema-free, browser-safe SSE byte-stream decoder shared by the web client and runtime/CLI.
import type { Attach, Failure, RunStart, StorySync, TimelineEvent } from "./projection.ts"

export type TurnStreamEvent = TimelineEvent | ({ kind: "error" } & Failure) | Attach | RunStart | StorySync

/** A data-less SSE frame after the last turn event, including for actions with no events. */
export const TURN_END_FRAME = "event: end\n\n"

export const isIncompleteStream = (e: unknown): boolean =>
  e instanceof Error && "_tag" in e && e._tag === "tavern/IncompleteStream"

const defaultIncomplete = (): Error & { _tag: "tavern/IncompleteStream" } =>
  Object.assign(new Error("incomplete event stream"), { _tag: "tavern/IncompleteStream" as const })

/** Decode a UTF-8 SSE byte stream into turn events. Handles LF and CRLF, multi-byte UTF-8 split across arbitrary
 *  chunks, and `attach` frames whose `kind` rides in the `event:` header; rejects when EOF leaves an unterminated
 *  frame or trailing bytes (unless `signal` was aborted). Returns true when the server confirms the turn ended. */
export const readTurnEvents = async <E = TurnStreamEvent>(
  body: ReadableStream<Uint8Array>,
  emit: (event: E) => void,
  signal?: AbortSignal,
  makeIncomplete: () => Error = defaultIncomplete,
): Promise<boolean> => {
  if (signal?.aborted) {
    try {
      await Promise.resolve(body.cancel()).catch(() => {})
    } catch {}
    return false
  }
  const reader = body.getReader()
  let reading = false
  let eof = false
  let cancelling: Promise<void> | undefined
  const cancel = () => {
    if (!cancelling) {
      try {
        cancelling = Promise.resolve(reader.cancel()).catch(() => {})
      } catch {
        cancelling = Promise.resolve()
      }
    }
    return cancelling
  }
  const onAbort = () => {
    if (reading) void cancel()
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  const decoder = new TextDecoder()
  let buffer = ""
  let ended = false
  let event = ""
  let data: string[] = []
  const flushLines = () => {
    let pos = 0
    let end: number
    while (!signal?.aborted && (end = buffer.indexOf("\n", pos)) >= 0) {
      const lineEnd = end > pos && buffer.charCodeAt(end - 1) === 13 ? end - 1 : end
      const line = buffer.slice(pos, lineEnd)
      pos = end + 1
      if (!line) {
        if (event === "end") {
          ended = true
          break
        }
        if (data.length) {
          const parsed: unknown = JSON.parse(data.join("\n"))
          const value =
            event && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
              ? { ...(parsed as Record<string, unknown>), kind: event }
              : parsed
          if (!signal?.aborted) emit(value as E)
        }
        event = ""
        data = []
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim()
      } else if (line.startsWith("data:")) {
        data.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5))
      }
    }
    if (pos > 0) buffer = buffer.slice(pos)
  }
  try {
    for (;;) {
      reading = true
      const { value, done } = await reader.read()
      reading = false
      if (signal?.aborted) return false
      if (done) {
        eof = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      flushLines()
      if (ended || signal?.aborted) return ended
    }
    buffer += decoder.decode()
    flushLines()
    if (signal?.aborted) return false
    if (buffer.trim() || event || data.length) throw makeIncomplete()
    return false
  } finally {
    reading = false
    signal?.removeEventListener("abort", onAbort)
    if (!eof) await cancel()
    reader.releaseLock()
  }
}
