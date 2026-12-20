// Reading ai-sdk's `fullStream` to its end. Cancelling the iterator early leaves a promise rejecting with `undefined`
// (ai 7.0.62, verified live), which crashes the process, so a stream is never cancelled: whoever wants it to end aborts
// the request's signal, and the drain runs on to the `abort` part ai-sdk then emits.
import type { Part } from "./call.ts"

/** A provider's error envelope among the raw chunks: the one that belongs to the `error` part after it. */
const envelope = (raw: unknown): unknown =>
  raw && typeof raw === "object" && ("error" in raw || ("type" in raw && raw.type === "error")) ? raw : undefined

/** Every part but `raw` goes to `part`, in order. An `error` part goes to `error` with the wire chunk just before it
 *  when that chunk is an error envelope (drivers emit the chunk right before its decoded part; a broken socket has
 *  none); `error` answers whether the stream failed, and after a failure the rest is read and dropped. Resolves to
 *  whether it failed; a throw from the iterator itself rejects. */
export const drain = async (
  stream: AsyncIterable<Part>,
  on: { readonly part: (p: Part) => void; readonly error: (error: unknown, raw: unknown) => boolean },
): Promise<boolean> => {
  let raw: unknown
  let failed = false
  for await (const p of stream) {
    if (failed) continue
    if (p.type === "raw") {
      raw = envelope(p.rawValue)
      continue
    }
    if (p.type === "error") failed = on.error(p.error, raw)
    else on.part(p)
    raw = undefined
  }
  return failed
}
