// The messages a stage sends, as each wire takes them: what of an assembled request goes out, where a system message
// may stand, the one prefill rule. No driver here: the documents a browser compiles go through it too.
import type { Message } from "./call.ts"
import type { Format } from "./url.ts"
import { stripTransformMetadata } from "./transform.ts"

/** Anthropic takes reasoning back only as a thinking block carrying its own reply's signature (or redacted data);
 *  @ai-sdk/anthropic drops any other reasoning part into a warning nobody reads, and an assistant message holding only
 *  such parts would go out as `content: []`, a 400. So unsigned reasoning (a Hat's written reasoning, another format's
 *  past reply) is dropped here on purpose, and a message left with nothing is not sent: `undefined`. */
export const signedOnly = (m: Message): Message | undefined => {
  if (m.role !== "assistant" || typeof m.content === "string") return m
  const content = m.content.filter((p) => {
    if (p.type !== "reasoning") return true
    const a = p.providerOptions?.anthropic
    return a?.signature != null || a?.redactedData != null
  })
  if (content.length === m.content.length) return m
  return content.length ? { ...m, content } : undefined
}

/** Wire placement. Anthropic and Gemini take system messages only as the leading run (top-level `system` /
 *  `systemInstruction`): Claude 4.x models reject mid-conversation `role: "system"` with 400 ("role 'system' is not
 *  supported on this model"), third-party Anthropic-compatible gateways often lack the `mid-conversation-system` beta,
 *  and `@ai-sdk/google` throws on any system message after the leading run. So on both formats every system message
 *  after the first non-system one goes out as `user`, content and cache breakpoints unchanged, while leading system
 *  messages stay untouched. */
export const wire = (format: Format, assembled: readonly Message[], prefill?: boolean): Message[] => {
  const messages: Message[] = []
  for (const m of stripTransformMetadata(assembled)) {
    // a message left out carries no breakpoint: cache.ts `compileCache` gave its mark to the message before
    const kept = format === "anthropic" ? signedOnly(m) : m
    if (kept) messages.push(kept)
  }
  // the one prefill rule: the request does not end in an assistant message (an assistant inside, or a tool result at the end, is fine)
  if (prefill === false && messages.at(-1)?.role === "assistant")
    throw new Error(
      "request ends in an assistant message, and this connection does not take a prefill (capabilities.prefill is false): end the hat's tail in a user or system message",
    )
  const head = messages.findIndex((m) => m.role !== "system")
  if (format === "openai-compatible" || head < 0) return messages
  return messages.map((msg, i) => (msg.role === "system" && i > head ? { ...msg, role: "user" } : msg))
}
