import { Schema } from "effect"
// Browser-safe SSE byte-stream decoder for turn events, shared by the web client and remote CLI.
import { readTurnEvents as readTurnEventsBase, type TurnStreamEvent } from "./sse-stream.ts"

export { TURN_END_FRAME, isIncompleteStream, type TurnStreamEvent } from "./sse-stream.ts"

/** EOF in the middle of a frame: the bytes stopped, not a frame the decoder could not read. */
export class IncompleteStream extends Schema.TaggedError<IncompleteStream>()("tavern/IncompleteStream", {}) {
  override get message() {
    return "incomplete event stream"
  }
}

/** Decode a UTF-8 SSE byte stream into turn events, throwing `IncompleteStream` on truncated frames. */
export const readTurnEvents = <E = TurnStreamEvent>(
  body: ReadableStream<Uint8Array>,
  emit: (event: E) => void,
  signal?: AbortSignal,
): Promise<boolean> => readTurnEventsBase(body, emit, signal, () => new IncompleteStream())
