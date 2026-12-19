// The messages a stage sends, as each wire takes them: what of an assembled request goes out, where a system message
// may stand, the one prefill rule. No driver here: the documents a browser compiles go through it too.
import type { Message } from "./call.ts"
import type { Format } from "./url.ts"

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

/** Wire placement. Anthropic takes a mid-conversation system message only directly after a user message (verified live:
 *  400 after assistant or tool_result), and @ai-sdk/anthropic hoists the first system block to top-level `system` when
 *  no leading system block opened the prompt (`head === 0`); those go out as `user`, content unchanged, while leading
 *  system messages (the head) stay untouched. Gemini takes system messages only as the leading run (they become
 *  systemInstruction; @ai-sdk/google throws on any later one), so every system message after the first non-system one
 *  goes out as user, content unchanged. */
export const wire = (format: Format, assembled: readonly Message[], prefill?: boolean): Message[] => {
  const messages: Message[] = []
  for (const m of assembled) {
    const kept = format === "anthropic" ? signedOnly(m) : m
    if (kept) {
      messages.push(kept)
      continue
    }
    // a message left out keeps its zone's cache breakpoint: it moves to the message before
    const cc = m.providerOptions?.anthropic?.cacheControl
    const prev = messages.at(-1)
    if (cc && prev)
      messages[messages.length - 1] = {
        ...prev,
        providerOptions: {
          ...prev.providerOptions,
          anthropic: { ...prev.providerOptions?.anthropic, cacheControl: cc },
        },
      }
  }
  // the one prefill rule: the request does not end in an assistant message (an assistant inside, or a tool result at the end, is fine)
  if (prefill === false && messages.at(-1)?.role === "assistant")
    throw new Error(
      "request ends in an assistant message, and this connection does not take a prefill (capabilities.prefill is false): end the hat's tail in a user or system message",
    )
  const head = messages.findIndex((m) => m.role !== "system")
  return messages.map((msg, i) => {
    if (msg.role !== "system") return msg
    const prev = messages[i - 1]?.role
    const rewrite =
      format === "anthropic"
        ? head === 0 || prev === "assistant" || prev === "tool"
        : format === "gemini" && head >= 0 && i > head
    return rewrite ? { ...msg, role: "user" } : msg
  })
}
