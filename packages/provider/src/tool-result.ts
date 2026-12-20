// What a tool call answers, and the one form it goes back to the model in. Pure (no ai-sdk), so a conversation's own
// modules (runtime chat-request.ts) rebuild a past turn's results byte for byte as the loop sent them.

/** What a call answers. `ok: false` is an outcome the model reads and can correct; `detail` stays in the trace and never
 *  reaches the model; `hint` does. */
export type ToolResult<T = unknown> =
  | { ok: true; value: T; hint?: string; detail?: unknown }
  | { ok: false; code: string; message: string; hint?: string; detail?: unknown }

/** How a call ended, read off its result: a refusal is coded `denied` (a person or a policy declined it; the runtime's
 *  catalog guard answers so), any other failure `failed`. */
export const toolCallStatus = (result: ToolResult): "completed" | "failed" | "denied" =>
  result.ok ? "completed" : result.code === "denied" ? "denied" : "failed"

/** A result as the model reads it back, the same bytes every time it is sent: the loop's next step and a later
 *  request rebuilt from what a conversation kept (runtime chat-request.ts) send one form, so a cached prefix holds. */
export const toolResultOutput = (result: ToolResult): { type: "text" | "error-text"; value: string } => ({
  type: result.ok ? "text" : "error-text",
  value: JSON.stringify(
    result.ok
      ? { ok: true, value: result.value, hint: result.hint }
      : { ok: false, code: result.code, message: result.message, hint: result.hint },
  ),
})
